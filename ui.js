/// <reference path="./graphy-plugin.d.ts" />
// @ts-check
/*
 * 脳出血 CT の 3 分類セグメンテーション（研究版）— GRAPHY-Next のプラグイン。
 *
 * 論文: Wu AN, et al. Multiclass segmentation of intracerebral hemorrhage, intraventricular hemorrhage,
 * and perihematomal edema: public CT dataset and benchmark model. Radiology Advances. 2026;3:umag036.
 * モデル: https://github.com/llgneuroresearch/IIPS-Docker（著者の配布。このプラグインには同梱しない）
 *
 * 流れ（「実行」1 回・同意 1 回）:
 *   1. 本体のボリューム読み込みで、並びと間隔を先に確かめる（使えないシリーズは送る前に止める）
 *   2. 本体が匿名化した DICOM の zip を計算機へ送る
 *   3. 計算機: ガントリーチルト補正 → nnU-Net（3d_fullres・5 fold）→ 元のスライスの格子へ戻す
 *   4. 体積と平均 CT 値は本体が測る（H66）。ROI マネージャに読み込み、SEG・SR・CSV で保存する
 *
 * 研究用。診断、手術の適応、予後の判定は出さない。
 */

export const PLUGIN_NAME = "脳出血 CT セグメンテーション";

export const CLASSES = [
  { value: 1, key: "ICH", name: "脳内出血（ICH）", color: [230, 80, 70] },
  { value: 2, key: "IVH", name: "脳室内出血（IVH）", color: [235, 205, 60] },
  { value: 3, key: "PHE", name: "血腫周囲浮腫（PHE）", color: [70, 130, 235] },
];

/** 論文の外部検証 183 例。体積差はモデル − 正解（mL）。 */
export const PAPER = {
  ICH: { dice: "0.90", icc: "0.98", bias: 0.02, loa: [-14.17, 14.21] },
  IVH: { dice: "0.67", icc: "0.84", bias: -1.91, loa: [-18.61, 14.78] },
  PHE: { dice: "0.53", icc: "0.80", bias: 11.15, loa: [-17.88, 40.18] },
};

export const RESEARCH_NOTE = "研究用です。診断には使わないでください。結果には見逃し・過大評価・取り違えが含まれます。必ず画像で確かめてください。";
export const LICENSE_NOTE =
  "このプラグインが取得して使うモデル（IIPS、Wu ら 2026）は、プラグインのコードとはライセンスが別です。" +
  "配布元のリポジトリは CC BY-NC 4.0（非営利のみ）で、重みへの適用は明記されていません。著者は研究目的に限るとしています。" +
  "営利目的で使うには、著者の許諾が必要になる可能性があります。";
export const LICENSE_URL = "https://github.com/llgneuroresearch/IIPS-Docker";
const LICENSE_KEY = "vis-ich-ct.license-acknowledged.v1";

// ---------------------------------------------------------------------------
// 計算機の上で走る Python。原本は python/ich_compute.py（scripts/embed.mjs で写す。ここは直さない）。
// ---------------------------------------------------------------------------
// <python>
export const PY = String.raw`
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
`;
// </python>

/** 計算機へ送るコード。 */
export function buildScript() {
  return "GRAPHY = {}\n" + PY;
}

// ---------------------------------------------------------------------------
// 純関数（node --test で試す）
// ---------------------------------------------------------------------------

/** @param {Uint8Array} bytes */
export function parseNpy(bytes) {
  const magic = [0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59];
  if (bytes.length < 10 || magic.some((b, i) => bytes[i] !== b)) throw new Error("npy-magic");
  const major = bytes[6];
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const hlen = major === 1 ? dv.getUint16(8, true) : dv.getUint32(8, true);
  const hstart = major === 1 ? 10 : 12;
  const header = new TextDecoder("latin1").decode(bytes.subarray(hstart, hstart + hlen));
  const descr = /'descr':\s*'([^']+)'/.exec(header)?.[1];
  if (/'fortran_order':\s*True/.test(header)) throw new Error("npy-fortran-order");
  if (descr !== "|u1" && descr !== "<u1") throw new Error("npy-dtype " + descr);
  const shape = (/'shape':\s*\(([^)]*)\)/.exec(header)?.[1] ?? "").split(",").map((s) => s.trim()).filter(Boolean).map(Number);
  const data = bytes.slice(hstart + hlen);
  if (data.length !== shape.reduce((a, b) => a * b, 1)) throw new Error("npy-length");
  return { shape, data };
}

/** 計算機の結果を確かめる。ラベルは 0〜3 だけ。外れたら直さずに止める。 */
export function checkLabels(data) {
  for (let i = 0; i < data.length; i++) if (data[i] > 3) return false;
  return true;
}

/**
 * 計算機のスライス（法線の順）が、本体のボリュームのどの k にあたるかを患者座標で対応づける。
 * @param {{ row: number[], col: number[], spacing: number[], positions: number[][] }} g
 * @param {number[]} shapeZyx
 * @param {{ dims: [number, number, number], worldToIndex: number[] }} vol
 * @returns {{ ok: true, kMap: Int32Array } | { ok: false, error: string }}
 */
export function mapSlices(g, shapeZyx, vol) {
  const [nz, ny, nx] = shapeZyx;
  const [vx, vy, vz] = vol.dims;
  if (nx !== vx || ny !== vy || nz !== vz || g.positions.length !== nz) return { ok: false, error: `grid-mismatch: ${nx}x${ny}x${nz} vs ${vx}x${vy}x${vz}` };
  const [, dy, dx] = g.spacing;
  const w = vol.worldToIndex;
  const toIndex = (p) => [0, 1, 2].map((r) => w[r * 4] * p[0] + w[r * 4 + 1] * p[1] + w[r * 4 + 2] * p[2] + w[r * 4 + 3]);
  const kMap = new Int32Array(nz);
  const seen = new Uint8Array(nz);
  const tol = 0.25; // ボクセル
  for (let k = 0; k < nz; k++) {
    const at = (i, j) => toIndex([0, 1, 2].map((a) => g.positions[k][a] + i * dx * g.row[a] + j * dy * g.col[a]));
    const c0 = at(0, 0), ci = at(nx - 1, 0), cj = at(0, ny - 1);
    const kk = Math.round(c0[2]);
    const okPlane = Math.abs(c0[0]) < tol && Math.abs(c0[1]) < tol &&
      Math.abs(ci[0] - (nx - 1)) < tol && Math.abs(ci[1]) < tol &&
      Math.abs(cj[0]) < tol && Math.abs(cj[1] - (ny - 1)) < tol;
    if (!okPlane || Math.abs(c0[2] - kk) > tol || kk < 0 || kk >= nz || seen[kk]) return { ok: false, error: `grid-mismatch at slice ${k}` };
    seen[kk] = 1;
    kMap[k] = kk;
  }
  return { ok: true, kMap };
}

export function reorderLabels(labels, kMap, nxy) {
  const out = new Uint8Array(labels.length);
  for (let k = 0; k < kMap.length; k++) out.set(labels.subarray(k * nxy, (k + 1) * nxy), kMap[k] * nxy);
  return out;
}

/**
 * 表示中のスタックと k の向きを、先頭スライスの画素で決める。どちらでもなければ null（移動はしない）。
 */
export function stackOrientation(first, stackCount, vol) {
  const [nx, ny, nz] = vol.dims;
  if (!first || first.cols !== nx || first.rows !== ny || stackCount !== nz) return null;
  const nxy = nx * ny;
  const same = (k) => {
    for (let p = 0; p < nxy; p++) {
      const a = first.data[p], b = vol.data[k * nxy + p];
      if (Math.abs(a - b) > 1e-3 * Math.max(1, Math.abs(b))) return false;
    }
    return true;
  };
  if (same(0)) return "forward";
  if (nz > 1 && same(nz - 1)) return "reverse";
  return null;
}

/** ICH・IVH があればその画素が最も多い k。無ければ前景が最も多い k。前景が無ければ null。 */
export function peakSlice(data, dims) {
  const [nx, ny, nz] = dims;
  const nxy = nx * ny;
  let best = null, bestScore = [0, 0];
  for (let k = 0; k < nz; k++) {
    let blood = 0, any = 0;
    for (let p = k * nxy; p < (k + 1) * nxy; p++) {
      if (data[p] === 1 || data[p] === 2) blood++;
      if (data[p] !== 0) any++;
    }
    if (blood > bestScore[0] || (blood === bestScore[0] && any > bestScore[1])) { best = k; bestScore = [blood, any]; }
  }
  return best;
}

/**
 * 本体の計測（H66）から、3 分類の行と合計を作る。無い分類は 0 mL（平均 CT 値は無し）。
 * @param {any[]} h66
 */
export function summarize(h66) {
  const rows = CLASSES.map((c) => {
    const m = h66.find((x) => x.label === c.value);
    return {
      ...c,
      voxelCount: m?.voxelCount ?? 0,
      volumeMl: m?.volumeMl ?? 0,
      meanHu: m?.stats?.mean ?? NaN,
      centroidLps: m?.centroidLps ?? null,
    };
  });
  const [ich, ivh, phe] = rows;
  return {
    rows,
    bloodMl: ich.volumeMl + ivh.volumeMl,
    pheToIch: ich.volumeMl > 0 ? phe.volumeMl / ich.volumeMl : null,
  };
}

const fmt = (v, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : "");
const signed = (v) => (v > 0 ? "+" : "") + v.toFixed(2);

export function paperText(key) {
  const p = PAPER[key];
  return `Dice ${p.dice}・体積差 ${signed(p.bias)} [${signed(p.loa[0])}, ${signed(p.loa[1])}] mL`;
}

export function toCsv(summary, meta) {
  const lines = [
    `# ${meta.model} / weights sha256 ${meta.weightsSha256} / ${meta.seriesLabel} / gantry tilt ${fmt(meta.tiltDeg, 2)} deg / research use only`,
    "class,volume_mL,mean_HU,voxels,centroid_L_mm,centroid_P_mm,centroid_S_mm",
    ...summary.rows.map((r) => [r.key, fmt(r.volumeMl, 4), fmt(r.meanHu), r.voxelCount,
      fmt(r.centroidLps?.[0]), fmt(r.centroidLps?.[1]), fmt(r.centroidLps?.[2])].join(",")),
  ];
  return "\ufeff" + lines.join("\r\n") + "\r\n";
}

export function srGroups(summary, target) {
  return summary.rows.filter((r) => r.voxelCount > 0).map((r) => {
    const measurements = [{ type: "volume", value: r.volumeMl, unit: "mL" }];
    if (Number.isFinite(r.meanHu)) measurements.push({ type: "meanValue", value: r.meanHu, unit: "[hnsf'U]" });
    return {
      trackingId: r.key,
      findingText: `${r.key}: automatic segmentation (research use only).`,
      seriesInstanceUid: target.seriesUid,
      measurements,
    };
  });
}

/** 失敗の理由を利用者向けの文にする。 */
export function explain(code) {
  const table = {
    "permission-denied": "このプラグインに外部の計算機を使う許可がありません",
    "no-endpoint": "環境設定 ＞ 外部の計算機 で計算機を登録してください",
    "colab-signin-required": "環境設定 ＞ 外部の計算機 で Google にログインしてください",
    "t4-not-available": "いまのプランでは Colab の GPU T4 が使えません。環境設定 ＞ 外部の計算機 で別の種類を登録してください",
    "colab-not-configured": "このアプリには Colab に接続するための設定がありません。Jupyter Server を登録してください",
    "local-unavailable": "この PC で実行する環境（Python・jupyter_server・ipykernel）がそろっていません",
  };
  return table[code] ? `${table[code]}（${code}）` : String(code);
}

/** 本体のボリューム読み込みが使えるシリーズか確かめる。使えなければ理由の文。 */
export async function loadTargetVolume(host, target) {
  let vol = null;
  try {
    vol = await host.loadVolume({ studyUid: target.studyUid, seriesUid: target.seriesUid });
  } catch (e) {
    const m = String(/** @type {any} */ (e)?.message ?? e);
    return { ok: false, error: /not evenly spaced/.test(m) ? `スライスの間隔が揃っていないので使えません（${m}）` : `ボリュームを読めませんでした（${m}）` };
  }
  if (!vol) return { ok: false, error: "このシリーズはボリュームとして読めません（間隔が揃っていない、または位置の情報が無い可能性があります）" };
  return { ok: true, vol };
}

/**
 * 推論して本体で測るところまで（画面と AI ツールで共通）。表示や保存はしない。
 * @returns {Promise<any>} 成功は {ok:true, summary, labels, vol, run}。失敗は {ok:false, error, cancelled?, detail?}
 */
export async function analyze(host, target, opts = {}) {
  const say = opts.onStatus ?? (() => {});
  if (String(target.modality).toUpperCase() !== "CT") return { ok: false, error: "CT のシリーズだけに使えます" };
  say("シリーズの並びを確かめています…");
  const loaded = await loadTargetVolume(host, target);
  if (!loaded.ok) return loaded;
  const vol = loaded.vol;
  say("送っています…");
  const r = await host.compute.runJob({
    inputs: [{ studyUid: target.studyUid, seriesUid: target.seriesUid, format: "dicom-zip" }],
    script: buildScript(),
    timeoutSec: 3 * 3600,
  }, { onProgress: (p, m) => say(`${Math.round(p * 100)}% ${m ?? ""}`) });
  if (!r.ok) return { ok: false, error: explain(r.error), code: r.error, cancelled: !!r.cancelled };
  if (r.status !== "ok") return { ok: false, error: `${r.errorName}: ${r.errorValue}`, code: r.errorValue, detail: r.stderr };
  const [lj, ln] = await Promise.all([r.readFile("labels.json"), r.readFile("labels.npy")]);
  if (!lj || !ln) return { ok: false, error: "結果が返りませんでした" };
  let run, npy;
  try {
    run = JSON.parse(new TextDecoder().decode(lj));
    npy = parseNpy(ln);
  } catch (e) {
    return { ok: false, error: `結果を読めませんでした（${String(/** @type {any} */ (e)?.message ?? e)}）` };
  }
  if (!checkLabels(npy.data)) return { ok: false, error: "結果のラベルが 0〜3 の範囲にありません" };
  const mapped = mapSlices(run.geometry, npy.shape, vol);
  if (!mapped.ok) return { ok: false, error: mapped.error };
  const labels = reorderLabels(npy.data, mapped.kMap, vol.dims[0] * vol.dims[1]);
  say("測っています…");
  const h66 = host.measureLabels({ data: labels, dims: vol.dims, indexToWorld: vol.indexToWorld }, vol, { labels: CLASSES.map((c) => c.value) });
  return { ok: true, summary: summarize(h66), labels, vol, run };
}

export const modelText = (run) => `IIPS nnU-Net 3d_fullres 5 folds (weights sha256 ${run.weightsSha256.slice(0, 12)})`;

export function algorithmOf(run) {
  return { type: "AUTOMATIC", name: "IIPS nnU-Net 3d_fullres (Wu et al. 2026)", version: `nnunetv2 ${run.nnunet}`.slice(0, 64), weightsSha256: run.weightsSha256 };
}

/** ROI マネージャへ出す。前景が無ければ何もしない。 */
export async function showResult(host, target, result) {
  const present = result.summary.rows.filter((r) => r.voxelCount > 0);
  if (present.length === 0 || !host.showLabelVolume) return null;
  const { vol, labels } = result;
  return host.showLabelVolume(target.tileId, {
    grid: { dims: vol.dims, ipp: vol.ipp, sliceStep: vol.sliceStep },
    data: labels,
    table: present.map((r) => ({ value: r.value, label: r.key, color: /** @type {[number, number, number]} */ (r.color) })),
    label: "ICH / IVH / PHE (IIPS)",
  });
}

// ---------------------------------------------------------------------------
// AI アシスタント向けのツール
// ---------------------------------------------------------------------------

/** このプラグインが出した Mask。 */
let shownIds = [];

export function licenseAcknowledged(storage = globalThis.localStorage) {
  try { return storage?.getItem(LICENSE_KEY) === "1"; } catch { return false; }
}

/** 3 分類を合わせた体積が最も大きいスライスへ移動する。並びの向きが分からなければ移動しない。 */
export async function jumpToPeak(host, target, result) {
  const k = peakSlice(result.labels, result.vol.dims);
  if (k === null || !host.goTo || !host.getPixelData) return null;
  const first = await host.getPixelData(target.tileId, { sliceIndex: 0 });
  const orient = stackOrientation(first, target.sliceCount, result.vol);
  if (!orient) return null;
  const sliceIndex = orient === "reverse" ? result.vol.dims[2] - 1 - k : k;
  host.goTo(target.tileId, { sliceIndex });
  return { k, sliceIndex };
}

export async function toolRun(host) {
  const target = (host.getTargets?.() ?? []).find((t) => t.kind === "image");
  if (!target) return { ok: false, reason: "no-image" };
  if (!licenseAcknowledged()) {
    return { ok: false, reason: "license-not-acknowledged", hint: "利用者が「解析」メニューからこのプラグインを開き、モデルのライセンスを確認してください" };
  }
  const result = await analyze(host, target);
  // 本体は外部の AI へ返す結果から error を落とす（自由な文章に患者名が入り得る）。返すのは短いコードだけ
  if (!result.ok) return { ok: false, reason: result.cancelled ? "declined" : "failed", code: /^[a-z0-9-]{1,40}/.exec(String(result.code ?? ""))?.[0] ?? null };
  const shown = await showResult(host, target, result);
  if (shown?.ok) shownIds.push(shown.segmentationId);
  await jumpToPeak(host, target, result);
  const s = result.summary;
  const r1 = (v) => Math.round(v * 10) / 10;
  return {
    ok: true,
    model: "IIPS (Wu et al. 2026)",
    volumeMl: Object.fromEntries(s.rows.map((r) => [r.key, r1(r.volumeMl)])),
    bloodMl: r1(s.bloodMl),
    tiltDeg: r1(result.run.tilt.degrees),
    shown: !!shown?.ok,
    note: "研究用。診断には使わない。PHE は大きめに出る傾向がある。",
  };
}

export function toolUndo(host) {
  if (typeof host.removeLabelVolume !== "function") return { ok: false, reason: "unsupported-host" };
  let removed = 0;
  const left = [];
  for (const id of shownIds) {
    if (host.removeLabelVolume(id)) removed++;
    else left.push(id);
  }
  shownIds = left;
  return { ok: true, removed, remaining: left.length };
}

export const aiTools = {
  ich_segment_run: async (_args, host) => toolRun(host),
  ich_segment_undo: async (_args, host) => toolUndo(host),
};

// ---------------------------------------------------------------------------
// 画面
// ---------------------------------------------------------------------------

/** @param {any} host */
export async function activate(host) {
  const target = (host.getTargets?.() ?? []).find((t) => t.kind === "image");
  if (!target) { host.notify(`${PLUGIN_NAME}: 画像のタイルを選んでから開いてください`); return; }
  if (typeof host.measureLabels !== "function") { host.notify(`${PLUGIN_NAME}: この GRAPHY-Next では使えません（本体を新しい版に更新してください）`); return; }
  const win = host.openWindow({ title: `${PLUGIN_NAME}（研究用）`, width: 760, height: 760 });
  const root = win.container;
  root.style.cssText = "font: 13px system-ui, sans-serif; padding: 12px; overflow: auto; display: flex; flex-direction: column; gap: 8px;";
  /** @type {Record<string, any>} */
  const state = (/** @type {any} */ (window).__ichState = { phase: "idle" });
  const el = (tag, props = {}, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === "testid") e.dataset.testid = v;
      else if (k === "style") e.style.cssText = v;
      else e[k] = v;
    }
    for (const c of kids) e.append(c);
    return e;
  };
  const note = "font-size: 12px; opacity: 0.85"; // 本体の窓の文字色を引き継ぐ（窓は暗色）
  const warnBox = "font-size: 12px; color: #6b3a00; background: #fdf0e3; border: 1px solid #e0b884; border-radius: 4px; padding: 4px 8px";
  const isCt = String(target.modality).toUpperCase() === "CT";
  const ack = el("input", { type: "checkbox", testid: "ich-license-ack", checked: licenseAcknowledged() });
  const runBtn = el("button", { textContent: "実行", testid: "ich-run" });
  const status = el("div", { testid: "ich-status", style: "min-height: 1.2em; white-space: pre-wrap" });
  const saveRow = el("div", { style: "display: none; gap: 6px; flex-wrap: wrap" });
  const saved = el("div", { testid: "ich-result" });
  const table = el("div", { testid: "ich-table" });
  const refreshRun = () => { runBtn.disabled = state.phase === "running" || !isCt || !ack.checked; };
  ack.addEventListener("change", () => {
    try { localStorage.setItem(LICENSE_KEY, ack.checked ? "1" : "0"); } catch { /* 覚えられないだけ */ }
    refreshRun();
  });
  root.append(
    el("div", { testid: "ich-research-only", textContent: RESEARCH_NOTE, style: warnBox }),
    el("div", {}, `対象: ${target.seriesLabel}（${target.modality}・${target.sliceCount} 枚）${isCt ? "" : " — CT のシリーズだけに使えます"}`),
    el("div", { style: note }, LICENSE_NOTE + " 配布元: " + LICENSE_URL),
    el("label", { style: "display: flex; gap: 6px; align-items: center" }, ack, "上の内容を確認し、非営利の研究目的で使います"),
    el("div", {}, runBtn),
    el("div", { style: note },
      "「実行」で、匿名化したこのシリーズを計算機へ送ります（送り先は次の画面に出ます）。初回は計算機が約 3.4 GB のモデルを取得します。" +
      "単純（非造影）の頭部 CT の軸位断が対象です。学習データのスライス厚は 3〜6.7 mm で、それより薄い画像は確かめられていません。" +
      "小児、外傷など他の原因の出血、急性期以外も確かめられていません。"),
    status, table, saveRow, saved,
  );
  refreshRun();

  const setStatus = (t) => { status.textContent = t; };
  const busy = (b) => {
    state.phase = b ? "running" : "idle";
    refreshRun();
    saveRow.querySelectorAll("button").forEach((x) => { /** @type {HTMLButtonElement} */ (x).disabled = b; });
  };
  win.setCloseGuard?.(() => (state.phase === "running" ? "計算の途中です。閉じると結果を受け取れません。" : null));
  win.onClose(async () => {
    if (!state.usedCompute || !host.compute.status) return;
    for (const e of await host.compute.status()) {
      if (e.kind === "colab" && e.runtime?.allocated) state.release = await host.compute.releaseRuntime(e.id, { ask: true });
    }
  });

  runBtn.addEventListener("click", async () => {
    Object.assign(state, { error: undefined, summary: null });
    table.replaceChildren(); saveRow.style.display = "none"; saved.replaceChildren();
    busy(true);
    state.usedCompute = true;
    try {
      // 前に出した結果は消してから出し直す
      if (host.removeLabelVolume && state.shown?.ok) host.removeLabelVolume(state.shown.segmentationId);
      state.shown = null;
      const result = await analyze(host, target, { onStatus: setStatus });
      if (!result.ok) {
        state.error = result.error; state.detail = result.detail;
        setStatus(result.cancelled ? "取り消しました" : `失敗: ${result.error}`);
        return;
      }
      Object.assign(state, { summary: result.summary, run: result.run });
      renderTable(result);
      renderSaveRow(result);
      state.shown = await showResult(host, target, result);
      if (state.shown && !state.shown.ok) saved.textContent = `ROI マネージャに読み込めませんでした: ${state.shown.error}`;
      state.lastGoTo = await jumpToPeak(host, target, result);
      const run = result.run;
      setStatus(`できました（${run.stages?.done ?? "?"} 秒・${run.gpu ?? run.device}）`);
    } catch (e) {
      state.error = String(/** @type {any} */ (e)?.message ?? e);
      setStatus(`失敗: ${state.error}`);
    } finally {
      busy(false);
    }
  });

  function renderTable(result) {
    const s = result.summary;
    const cell = "padding: 3px 8px; border-bottom: 1px solid #d5dbe1; text-align: left";
    const head = ["分類", "体積 mL", "平均 HU", "論文の外部検証（モデル − 正解）"];
    const tilt = result.run.tilt;
    const lines = [
      el("table", { style: "border-collapse: collapse; font-size: 12px" },
        el("tr", {}, ...head.map((h) => el("th", { textContent: h, style: cell }))),
        ...s.rows.map((r) => el("tr", { testid: `ich-row-${r.key}` },
          ...[r.name, fmt(r.volumeMl, 2), fmt(r.meanHu), paperText(r.key)].map((v) => el("td", { textContent: v, style: cell }))))),
      el("div", { testid: "ich-blood", textContent: `出血の合計（ICH＋IVH）: ${fmt(s.bloodMl, 2)} mL` }),
      el("div", { testid: "ich-ratio", textContent: `PHE ÷ ICH: ${s.pheToIch === null ? "—（ICH が 0 mL）" : fmt(s.pheToIch, 2)}` }),
      el("div", { style: note, textContent: "PHE は正解より大きめに出る傾向があります（特に小脳・脳幹では一致が低い）。ICH と IVH が接する所は、専門家でも境界が分かれます。" }),
      el("div", { testid: "ich-tilt", style: note, textContent: tilt.corrected
        ? `ガントリーの傾き ${fmt(tilt.degrees)}° を補正してから推論しました（面内のずれ最大 ${fmt(tilt.maxShiftMm)} mm）。傾いた画像の精度は論文で確かめられていません。`
        : "ガントリーの傾きはありません。" }),
    ];
    if (s.rows.every((r) => r.voxelCount === 0)) lines.unshift(el("div", { testid: "ich-none", textContent: "出血・浮腫は見つかりませんでした（見逃しがありえます）。" }));
    table.replaceChildren(...lines);
  }

  function renderSaveRow(result) {
    const { summary, labels, vol, run } = result;
    const present = summary.rows.filter((r) => r.voxelCount > 0);
    const csv = el("button", { textContent: "CSV で保存", testid: "ich-save-csv" });
    const buttons = [csv];
    const said = (kind, res) => {
      saved.textContent = res.ok ? `${kind} を保存しました（${res.seriesInstanceUid ?? res.filePath}）。` : res.cancelled ? "保存を取り消しました" : `${kind} の保存に失敗しました: ${res.error}`;
    };
    if (present.length > 0) {
      const seg = el("button", { textContent: "SEG で保存", testid: "ich-save-seg" });
      const sr = el("button", { textContent: "SR で保存", testid: "ich-save-sr" });
      buttons.unshift(seg, sr);
      seg.addEventListener("click", async () => {
        busy(true);
        const res = await host.saveSegmentation({
          reference: { studyUid: target.studyUid, seriesUid: target.seriesUid },
          grid: { dims: vol.dims, spacing: vol.spacing, ipp: vol.ipp, iop: vol.iop, sliceStep: vol.sliceStep },
          seriesDescription: modelText(run).slice(0, 60),
          algorithm: algorithmOf(run),
          labels: { data: labels, table: present.map((r) => ({ value: r.value, label: r.key, color: /** @type {[number, number, number]} */ (r.color), description: modelText(run) })) },
        });
        state.savedSeg = res;
        said("SEG", res);
        busy(false);
      });
      sr.addEventListener("click", async () => {
        busy(true);
        const res = await host.saveStructuredReport(target.tileId, {
          seriesDescription: "ICH IVH PHE volumes (research)",
          documentTitle: "Intracerebral hemorrhage volumes (research use only)",
          algorithm: algorithmOf(run),
          groups: srGroups(summary, target),
          findings: [{ label: "Note", text: `${modelText(run)}; gantry tilt ${fmt(run.tilt.degrees, 2)} deg; measured by GRAPHY-Next. Research use only; not for diagnosis.` }],
        });
        state.savedSr = res;
        said("SR", res);
        busy(false);
      });
    }
    csv.addEventListener("click", async () => {
      const bytes = new TextEncoder().encode(toCsv(summary, { model: modelText(run), weightsSha256: run.weightsSha256, seriesLabel: target.seriesLabel, tiltDeg: run.tilt.degrees }));
      const res = await host.file.saveAs({ defaultName: "ich-volumes.csv", bytes, filters: [{ name: "CSV", extensions: ["csv"] }] });
      state.savedCsv = res;
      said("CSV", res);
    });
    saveRow.replaceChildren(...buttons);
    saveRow.style.display = "flex";
  }
}
