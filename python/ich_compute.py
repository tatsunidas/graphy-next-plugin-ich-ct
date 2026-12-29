"""脳出血 CT の 3 分類セグメンテーション（計算機の上で動くコード）。

このファイルが原本で、scripts/embed.mjs が ui.js へ写す。ui.js 側を直接直さない。

流れ: 匿名化された DICOM の zip → 元のスライスのまま並べる → ガントリーチルト補正 → 向きをそろえる
→ HU を切り詰めて NIfTI → nnU-Net（著者の配布する重み）→ 元のスライスの格子へ戻す。
"""

import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import time
import zipfile
from importlib import metadata as _md

import numpy as np

# 著者の配布する重み（https://github.com/llgneuroresearch/IIPS-Docker の Dockerfile の MODEL_URL）。
# 配布元が差し替えても黙って使わないように、大きさと SHA-256 を固定する。
# チェックポイントは pickle として読まれるので、ハッシュの照合は安全のためにも必要。
WEIGHTS_URL = ('https://drive.usercontent.google.com/download?id=1SvGhxReZe3SbaGfiOrmvjmoVqMxibyW0'
               '&export=download&confirm=t')
WEIGHTS_SIZE = 3355590127
WEIGHTS_SHA256 = '4ddaf3449a44ad83f8d733bcc50bf4412a9c77cb5a6d82e6a40e44e68b3e8888'
MODEL_DIR = 'Dataset003_WinMultiICHv4/nnUNetTrainer__nnUNetPlans__3d_fullres'
NNUNET_VERSION = '2.8.1'

# 公式の前処理（assets/preprocess.py）と同じ切り詰めの範囲
CLIP_HU = (-10.0, 140.0)
LABELS = (0, 1, 2, 3)  # 背景・ICH・IVH・PHE
AIR_HU = -1024.0
# 本体の sliceGeometry と同じ等間隔の基準: ずれが max(0.01 mm, 公称間隔の 1%) 以下
SPACING_TOL_MM = 0.01
SPACING_TOL_REL = 0.01
# これ以下の面内のずれ（ボクセル）は補間しない（傾き無しの画素を変えないため）
SHIFT_EPS_VOXEL = 0.01


class Refused(RuntimeError):
    pass


def read_series(zip_bytes):
    """zip の DICOM を、法線方向の順に並べた (volume[k,j,i] の HU, 幾何) にする。"""
    import pydicom

    items = []
    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as z:
        for name in z.namelist():
            if name.endswith('/'):
                continue
            items.append(pydicom.dcmread(io.BytesIO(z.read(name))))
    if len(items) < 8:
        raise Refused('too-few-slices: スライスが %d 枚しかありません（8 枚以上が必要です）' % len(items))
    first = items[0]
    if str(first.get('Modality', '')).upper() != 'CT':
        raise Refused('not-applicable: CT のシリーズだけに使えます（このシリーズは %s）' % (first.get('Modality') or '不明'))
    for d in items:
        if int(d.get('NumberOfFrames', 1) or 1) != 1:
            raise Refused('multiframe: マルチフレームの DICOM には対応していません')
        if d.get('ImageOrientationPatient') is None or d.get('ImagePositionPatient') is None or d.get('PixelSpacing') is None:
            raise Refused('no-geometry: 患者座標（間隔・位置・向き）の無い画像があります')

    iop = np.array(first.ImageOrientationPatient, dtype=float)
    row, col = iop[:3], iop[3:]
    normal = np.cross(row, col)
    ps = np.array(first.PixelSpacing, dtype=float)  # [行の間隔 dy, 列の間隔 dx]
    shape = (int(first.Rows), int(first.Columns))
    for d in items:
        if (int(d.Rows), int(d.Columns)) != shape or not np.allclose(np.array(d.ImageOrientationPatient, float), iop, atol=1e-4) \
                or not np.allclose(np.array(d.PixelSpacing, float), ps, atol=1e-5):
            raise Refused('mixed-geometry: 向きや大きさの違う画像が混ざっています')

    items.sort(key=lambda d: float(np.dot(np.array(d.ImagePositionPatient, float), normal)))
    positions = np.array([d.ImagePositionPatient for d in items], dtype=float)
    depth = positions @ normal
    n = len(items)
    step = (depth[-1] - depth[0]) / (n - 1)
    if np.min(np.diff(depth)) <= SPACING_TOL_MM:
        raise Refused('duplicate-positions: 同じ位置のスライスが 2 枚以上あります')
    tol = max(SPACING_TOL_MM, SPACING_TOL_REL * step)
    deviation = float(np.max(np.abs(depth - (depth[0] + step * np.arange(n)))))
    if deviation > tol:
        raise Refused('uneven-spacing: スライスの間隔が揃っていません（ずれ %.3f mm、許容 %.3f mm）' % (deviation, tol))

    vol = np.empty((n,) + shape, dtype=np.float32)
    for k, d in enumerate(items):
        vol[k] = d.pixel_array.astype(np.float32) * float(d.get('RescaleSlope', 1) or 1) + float(d.get('RescaleIntercept', 0) or 0)
    geom = {'row': row, 'col': col, 'normal': normal, 'dy': float(ps[0]), 'dx': float(ps[1]),
            'dz': float(step), 'positions': positions}
    return vol, geom


def slice_shifts(geom):
    """各スライスの、先頭スライスに対する面内のずれ（ボクセル単位。行の向き = col、列の向き = row）。"""
    rel = geom['positions'] - geom['positions'][0]
    return (rel @ geom['col']) / geom['dy'], (rel @ geom['row']) / geom['dx']


def tilt_info(geom):
    rel = geom['positions'][-1] - geom['positions'][0]
    depth = float(rel @ geom['normal'])
    inplane = float(np.linalg.norm(rel - depth * geom['normal']))
    sj, si = slice_shifts(geom)
    spread = max(float(np.ptp(sj)), float(np.ptp(si)))
    return {'degrees': float(np.degrees(np.arctan2(inplane, depth))),
            'corrected': bool(spread > SHIFT_EPS_VOXEL),
            'maxShiftMm': float(max(np.ptp(sj) * geom['dy'], np.ptp(si) * geom['dx']))}


def shift_axis(a, s, axis, length, cval):
    """a を axis 方向に s ボクセル（正 = 添字が増える向き）ずらし、長さ length にする。線形補間。"""
    a = np.moveaxis(a, axis, 0)
    n = a.shape[0]
    src = np.arange(length, dtype=float) - s
    i0 = np.floor(src).astype(np.int64)
    w = (src - i0).astype(np.float32)
    out = np.zeros((length,) + a.shape[1:], dtype=np.float32)
    for off, weight in ((0, 1.0 - w), (1, w)):
        idx = i0 + off
        inside = (idx >= 0) & (idx < n)
        wt = weight.reshape((-1,) + (1,) * (a.ndim - 1))
        out[inside] += wt[inside] * a[idx[inside]]
        out[~inside] += wt[~inside] * cval
    return np.moveaxis(out, 0, axis)


def correct_tilt(vol, geom):
    """スライスを面内で平行移動して直交した格子にする。戻り値の offsets は逆変換に使う。"""
    sj, si = slice_shifts(geom)
    n, ny, nx = vol.shape
    if not tilt_info(geom)['corrected']:
        return vol, {'sj': np.zeros(n), 'si': np.zeros(n), 'shape': (ny, nx), 'min': (0.0, 0.0)}
    mj, mi = float(np.min(sj)), float(np.min(si))
    oj, oi = sj - mj, si - mi
    hy, hx = ny + int(np.ceil(np.max(oj) - 1e-6)), nx + int(np.ceil(np.max(oi) - 1e-6))
    out = np.empty((n, hy, hx), dtype=np.float32)
    for k in range(n):
        out[k] = shift_axis(shift_axis(vol[k], oj[k], 0, hy, AIR_HU), oi[k], 1, hx, AIR_HU)
    return out, {'sj': oj, 'si': oi, 'shape': (ny, nx), 'min': (mj, mi)}


def restore_labels(lab, offsets):
    """補正した格子のラベルを、元のスライスの格子へ戻す（ラベルごとに線形補間し、最大のものを採る）。"""
    ny, nx = offsets['shape']
    n = lab.shape[0]
    if lab.shape[1:] == (ny, nx) and not np.any(offsets['sj']) and not np.any(offsets['si']):
        return lab.astype(np.uint8)
    out = np.zeros((n, ny, nx), dtype=np.uint8)
    for k in range(n):
        score = np.stack([
            shift_axis(shift_axis((lab[k] == v).astype(np.float32), -offsets['sj'][k], 0, ny, float(v == 0)),
                       -offsets['si'][k], 1, nx, float(v == 0))
            for v in LABELS])
        out[k] = np.argmax(score, axis=0).astype(np.uint8)
    return out


def canonical_flips(geom):
    """公式の手順（dcm2niix の出力: 列が患者の左へ・行が前へ・スライスが頭へ）にそろえる反転。軸の入れ替えはしない。

    配布元の学習データセットは行が後ろ向き（DICOM と同じ順）だが、重みは 3 軸とも反転の拡張で学習され、
    推論でも全反転の平均を取るので、反転の向きは結果にほぼ影響しない。
    """
    row, col, normal = geom['row'], geom['col'], geom['normal']
    if abs(normal[2]) < np.cos(np.radians(45)):
        raise Refused('not-axial: 軸位断（アキシャル）のシリーズだけに使えます')
    if abs(row[0]) < abs(row[1]) or abs(col[1]) < abs(col[0]):
        raise Refused('orientation: 面内が 90 度回った向きの画像には対応していません')
    # LPS で +x = 患者の左、+y = 後ろ、+z = 頭
    return (bool(normal[2] < 0), bool(col[1] > 0), bool(row[0] < 0))  # (k, j, i)


def flip3(a, flips):
    axes = tuple(ax for ax, f in enumerate(flips) if f)
    return np.flip(a, axes) if axes else a


def canonical_affine(geom, shape, flips, offsets):
    """並べ替えた配列 [k,j,i] の (i,j,k) → RAS の 4x4。"""
    n, ny, nx = shape
    vi = geom['row'] * geom['dx']
    vj = geom['col'] * geom['dy']
    vk = geom['normal'] * geom['dz']
    mj, mi = offsets['min']
    origin = geom['positions'][0] + mi * vi + mj * vj
    for flip, size, vec in ((flips[2], nx, 'i'), (flips[1], ny, 'j'), (flips[0], n, 'k')):
        if not flip:
            continue
        if vec == 'i':
            origin = origin + (size - 1) * vi
            vi = -vi
        elif vec == 'j':
            origin = origin + (size - 1) * vj
            vj = -vj
        else:
            origin = origin + (size - 1) * vk
            vk = -vk
    lps = np.eye(4)
    lps[:3, 0], lps[:3, 1], lps[:3, 2], lps[:3, 3] = vi, vj, vk, origin
    return np.diag([-1.0, -1.0, 1.0, 1.0]) @ lps


def write_input(vol, geom, offsets, path):
    """切り詰め・並べ替えをして NIfTI に書く。戻り値は反転の指定。"""
    import nibabel as nib

    flips = canonical_flips(geom)
    arr = np.ascontiguousarray(flip3(np.clip(vol, *CLIP_HU), flips))
    affine = canonical_affine(geom, arr.shape, flips, offsets)
    img = nib.Nifti1Image(arr.transpose(2, 1, 0).astype(np.float32), affine)
    img.set_qform(affine, 1)
    img.set_sform(affine, 1)
    img.header.set_xyzt_units('mm')
    nib.save(img, path)
    return flips


def read_output(path, expected_shape):
    """nnU-Net の出力を [k,j,i] で読み、型・範囲・大きさを確かめる。外れたら直さずに止める。"""
    import nibabel as nib

    data = np.asanyarray(nib.load(path).dataobj).transpose(2, 1, 0)
    if data.shape != tuple(expected_shape):
        raise Refused('bad-output: 出力の大きさ %s が入力 %s と違います' % (data.shape, tuple(expected_shape)))
    rounded = np.rint(data)
    if not np.all(np.isfinite(data)) or not np.allclose(data, rounded) or rounded.min() < 0 or rounded.max() > max(LABELS):
        raise Refused('bad-output: 出力が 0〜%d の整数ではありません' % max(LABELS))
    return rounded.astype(np.uint8)


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for block in iter(lambda: f.read(1 << 20), b''):
            h.update(block)
    return h.hexdigest()


def fetch_weights(cache, url=WEIGHTS_URL, size=WEIGHTS_SIZE, sha=WEIGHTS_SHA256, progress=lambda p: None):
    """重みの zip を用意し、3d_fullres だけを展開する。戻り値は nnUNet_results にするフォルダ。"""
    import urllib.request

    results = os.path.join(cache, sha[:16])
    marker = os.path.join(results, '.complete')
    if os.path.exists(marker):
        return results
    os.makedirs(cache, exist_ok=True)
    archive = os.path.join(cache, 'Dataset003_WinMultiICHv4.zip')
    if not os.path.exists(archive) or os.path.getsize(archive) != size or sha256_of(archive) != sha:
        part = archive + '.part'
        done = 0
        with urllib.request.urlopen(url) as res, open(part, 'wb') as out:
            for block in iter(lambda: res.read(1 << 20), b''):
                out.write(block)
                done += len(block)
                progress(min(done / size, 1.0))
        got_size, got_sha = os.path.getsize(part), sha256_of(part)
        if got_size != size or got_sha != sha:
            os.remove(part)
            raise Refused('weights-mismatch: 取得した重みが固定した内容と違います（大きさ %d、SHA-256 %s）。'
                          '配布元が差し替えられた可能性があります' % (got_size, got_sha))
        os.replace(part, archive)
    shutil.rmtree(results, ignore_errors=True)
    with zipfile.ZipFile(archive) as z:
        for info in z.infolist():
            name = info.filename
            if info.is_dir() or not name.startswith(MODEL_DIR + '/') or '..' in name.split('/'):
                continue
            keep = name.endswith(('/plans.json', '/dataset.json', '/checkpoint_final.pth'))
            if keep and 'crossval' not in name:
                z.extract(info, results)
    missing = [f for f in ['plans.json', 'dataset.json'] + ['fold_%d/checkpoint_final.pth' % i for i in range(5)]
               if not os.path.exists(os.path.join(results, MODEL_DIR, f))]
    if missing:
        raise Refused('weights-incomplete: 重みの zip に %s がありません' % ', '.join(missing))
    open(marker, 'w').close()
    # Colab は容量が限られるので、展開が終わったら zip は消す
    if is_colab():
        os.remove(archive)
    return results


def installed(dist):
    try:
        return _md.version(dist)
    except _md.PackageNotFoundError:
        return None


def is_colab():
    import importlib.util
    if os.environ.get('COLAB_RELEASE_TAG'):
        return True
    try:
        return importlib.util.find_spec('google.colab') is not None
    except ModuleNotFoundError:
        return False


def ensure_packages(want):
    """want = {配布名: 版 or None}。Colab では足りないものを入れ、それ以外では入れ方を示して止める。"""
    missing = [n if v is None else '%s==%s' % (n, v) for n, v in want.items()
               if installed(n) is None or (v is not None and installed(n) != v)]
    if not missing:
        return
    if not is_colab():
        raise Refused('missing-packages: この計算機に足りないものがあります。次のコマンドで入れてください: '
                      '"%s" -m pip install %s' % (sys.executable, ' '.join(missing)))
    subprocess.check_call([sys.executable, '-m', 'pip', 'install', '-q', '--disable-pip-version-check'] + missing)


def decoder_packages(zip_bytes):
    """圧縮された画素を読むのに要る追加の部品。"""
    import pydicom

    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as z:
        name = next(n for n in z.namelist() if not n.endswith('/'))
        ds = pydicom.dcmread(io.BytesIO(z.read(name)), stop_before_pixels=True)
    ts = ds.file_meta.TransferSyntaxUID
    if not ts.is_compressed:
        return {}
    return {'pylibjpeg': None, 'pylibjpeg-libjpeg': None, 'pylibjpeg-openjpeg': None}


def pick_device():
    """使える GPU か、実際に小さな畳み込みを回して確かめる（is_available だけでは分からない）。"""
    import torch

    if not torch.cuda.is_available():
        return 'cpu', None
    try:
        x = torch.zeros((1, 1, 8, 8, 8), device='cuda')
        torch.nn.Conv3d(1, 1, 3).cuda()(x).sum().item()
    except RuntimeError:
        return 'cpu', None
    return 'cuda', torch.cuda.get_device_name(0)


def run_nnunet(in_dir, out_dir, results, device, work):
    env = {**os.environ, 'nnUNet_results': results, 'nnUNet_raw': os.path.join(work, 'raw'),
           'nnUNet_preprocessed': os.path.join(work, 'pre'), 'PYTHONIOENCODING': 'utf-8'}
    code = ('import sys; from nnunetv2.inference.predict_from_raw_data import predict_entry_point as m; '
            'sys.exit(m())')
    cmd = [sys.executable, '-c', code, '-i', in_dir, '-o', out_dir, '-d', '003', '-c', '3d_fullres',
           '-device', device, '-npp', '1', '-nps', '1']
    proc = subprocess.run(cmd, capture_output=True, encoding='utf-8', errors='replace', env=env)
    if proc.returncode != 0:
        tail = (proc.stderr or proc.stdout or '').strip().splitlines()[-30:]
        print('\n'.join(tail), file=sys.stderr, flush=True)
        last = next((l for l in reversed(tail) if l.strip()), 'unknown error')
        raise Refused('nnunet-failed: ' + last[:500])


def stage(t0, stages, name, p):
    stages[name] = round(time.time() - t0, 1)
    print('__progress__', p, name, flush=True)


def main(cfg):
    t0, stages = time.time(), {}
    stage(t0, stages, 'setup', 0.02)
    ensure_packages({'pydicom': None, 'nibabel': None})
    zip_bytes = open('inputs/0.zip', 'rb').read()
    ensure_packages(decoder_packages(zip_bytes))
    vol, geom = read_series(zip_bytes)
    tilt = tilt_info(geom)
    corrected, offsets = correct_tilt(vol, geom)

    ensure_packages({'nnunetv2': NNUNET_VERSION})
    device, gpu = pick_device()
    if device == 'cpu' and is_colab():
        raise Refused('no-gpu: この計算機には使える GPU がありません')
    stage(t0, stages, 'packages', 0.15)

    cache = os.environ.get('GN_ICH_CACHE') or os.path.join(os.path.expanduser('~'), '.cache', 'gn-ich-ct')
    results = fetch_weights(cache, progress=lambda p: print('__progress__', 0.15 + 0.35 * p, 'weights', flush=True))
    stage(t0, stages, 'weights', 0.5)

    work = os.path.abspath('work')
    shutil.rmtree(work, ignore_errors=True)
    in_dir, out_dir = os.path.join(work, 'in'), os.path.join(work, 'out')
    os.makedirs(in_dir)
    flips = write_input(corrected, geom, offsets, os.path.join(in_dir, 'case_0000.nii.gz'))
    stage(t0, stages, 'prepared', 0.55)

    try:
        run_nnunet(in_dir, out_dir, results, device, work)
    except Refused:
        if device != 'cuda' or is_colab():
            raise
        device, gpu = 'cpu', None
        run_nnunet(in_dir, out_dir, results, device, work)
    stage(t0, stages, 'inferred', 0.9)

    lab = flip3(read_output(os.path.join(out_dir, 'case.nii.gz'), corrected.shape), flips)
    lab = np.ascontiguousarray(restore_labels(np.ascontiguousarray(lab), offsets))
    os.makedirs('outputs', exist_ok=True)
    np.save('outputs/labels.npy', lab)
    stage(t0, stages, 'done', 1.0)
    with open('outputs/labels.json', 'w', encoding='utf-8') as f:
        json.dump({
            'model': 'IIPS (nnU-Net Dataset003_WinMultiICHv4 3d_fullres, 5 folds)',
            'nnunet': installed('nnunetv2'),
            'weightsSha256': WEIGHTS_SHA256,
            'shape': list(lab.shape),
            'geometry': {'row': geom['row'].tolist(), 'col': geom['col'].tolist(),
                         'spacing': [geom['dz'], geom['dy'], geom['dx']], 'positions': geom['positions'].tolist()},
            'tilt': tilt,
            'device': device,
            'gpu': gpu,
            'stages': stages,
        }, f, ensure_ascii=False)


if 'GRAPHY' in globals():
    main(GRAPHY)  # noqa: F821  ui.js が先頭に足す設定
