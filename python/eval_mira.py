"""配布元のデータセット（NIfTI の画像と正解マスク）で、プラグインの計算機側を通して確かめる。

データは同梱しない。各自で利用規約に同意して取得する。場所は引数で渡す。

  python eval_mira.py check-input <dataset> [--limit N]
      NIfTI → DICOM → プラグインの前処理 が、公式の前処理（HU の切り詰め）と同じ画素になるか（推論なし）
  python eval_mira.py export <dataset> <case> <out> [--shear DEG]
      1 症例を DICOM にして <out>/dcm に書く（アプリに取り込んで通すため）。
  python eval_mira.py score <dataset> <out> <seg.dcm>
      export した症例をアプリで分割して保存した SEG を、正解と比べる。
  python eval_mira.py run <dataset> <case> <out> [--shear DEG] [--no-correction]
      1 症例を推論して、分類ごとの Dice と体積を正解と比べる。
      --shear は、元の画像を斜めに積み直してガントリーチルトを模擬する。--no-correction はその負例。

⚠ このデータセットの大部分は、モデルの学習に使われている。ここの値は汎化性能の証拠にはならない。
"""

import argparse
import glob
import io
import json
import os
import time
import zipfile

import numpy as np

import ich_compute as ic

NAMES = {1: 'ICH', 2: 'IVH', 3: 'PHE'}


def load(path):
    """[k,j,i] の配列と、LPS の (行の向き, 列の向き, 原点, 間隔)。斜めに積まれた並びは受けない。"""
    import nibabel as nib

    img = nib.load(path)
    lps = np.diag([-1.0, -1.0, 1.0, 1.0]) @ img.affine
    spacing = np.linalg.norm(lps[:3, :3], axis=0)
    unit = lps[:3, :3] / spacing
    row, col, normal = unit[:, 0], unit[:, 1], unit[:, 2]
    if abs(float(np.dot(normal, np.cross(row, col)))) < 1 - 1e-4:
        raise SystemExit('この NIfTI は直交格子ではありません: ' + path)
    data = np.asanyarray(img.dataobj).transpose(2, 1, 0)
    if np.dot(normal, np.cross(row, col)) < 0:
        data, lps = data[::-1], lps.copy()
        lps[:3, 3] += lps[:3, 2] * (data.shape[0] - 1)
        lps[:3, 2] *= -1
    return data, row, col, lps[:3, 3].copy(), spacing


def shear_slices(data, shift_rows, cval, nearest=False):
    """スライス k を行の向きに -shift_rows[k] ずらす（面内の原点が shift_rows[k] ずれた撮り方）。"""
    out = np.empty(data.shape, np.float32)
    for k, s in enumerate(shift_rows):
        if nearest:
            s = np.rint(s)
        out[k] = ic.shift_axis(data[k].astype(np.float32), -s, 0, data.shape[1], cval)
    return out


def shifts_for(shape, spacing, deg):
    k = np.arange(shape[0]) - (shape[0] - 1) / 2
    return k * spacing[2] * np.tan(np.radians(deg)) / spacing[1]


def to_zip(data, row, col, origin, spacing, shift_rows):
    import pydicom

    normal = np.cross(row, col)
    buf = io.BytesIO()
    study, series = pydicom.uid.generate_uid(), pydicom.uid.generate_uid()
    with zipfile.ZipFile(buf, 'w') as z:
        for k in range(data.shape[0]):
            ds = pydicom.Dataset()
            ds.file_meta = pydicom.dataset.FileMetaDataset()
            ds.file_meta.TransferSyntaxUID = pydicom.uid.ExplicitVRLittleEndian
            ds.file_meta.MediaStorageSOPClassUID = '1.2.840.10008.5.1.4.1.1.2'
            ds.file_meta.MediaStorageSOPInstanceUID = pydicom.uid.generate_uid()
            ds.SOPClassUID = ds.file_meta.MediaStorageSOPClassUID
            ds.SOPInstanceUID = ds.file_meta.MediaStorageSOPInstanceUID
            ds.StudyInstanceUID, ds.SeriesInstanceUID = study, series
            ds.Modality = 'CT'
            ds.Rows, ds.Columns = data.shape[1:]
            ds.PixelSpacing = ['%.8f' % spacing[1], '%.8f' % spacing[0]]
            ds.ImageOrientationPatient = ['%.8f' % v for v in np.concatenate([row, col])]
            ipp = origin + k * spacing[2] * normal + shift_rows[k] * spacing[1] * col
            ds.ImagePositionPatient = ['%.5f' % v for v in ipp]
            ds.SamplesPerPixel, ds.PhotometricInterpretation = 1, 'MONOCHROME2'
            ds.BitsAllocated, ds.BitsStored, ds.HighBit, ds.PixelRepresentation = 16, 16, 15, 1
            ds.RescaleSlope, ds.RescaleIntercept = 1, 0
            ds.WindowCenter, ds.WindowWidth = 40, 80  # 開いたときに脳が見える窓
            # 配布物には画像の外の余白が 16 bit に収まらない値の症例がある。そのまま詰めると正の値に化ける
            ds.PixelData = np.clip(np.rint(data[k]), -32768, 32767).astype(np.int16).tobytes()
            one = io.BytesIO()
            ds.save_as(one, enforce_file_format=True)
            z.writestr('%05d.dcm' % k, one.getvalue())
    return buf.getvalue()


def cases(root):
    return sorted(glob.glob(os.path.join(root, 'volumes', '*.nii.gz')))


def check_input(root, limit):
    import tempfile
    import nibabel as nib

    paths = cases(root)[:limit]
    bad = []
    for p in paths:
        data, row, col, origin, spacing = load(p)
        vol, geom = ic.read_series(to_zip(data, row, col, origin, spacing, np.zeros(data.shape[0])))
        with tempfile.TemporaryDirectory() as d:
            out = os.path.join(d, 'x.nii.gz')
            corrected, offsets = ic.correct_tilt(vol, geom)
            flips = ic.write_input(corrected, geom, offsets, out)
            ours = ic.flip3(np.asanyarray(nib.load(out).dataobj).transpose(2, 1, 0), flips)
        official = np.clip(data.astype(np.float32), *ic.CLIP_HU)
        if corrected is not vol or not np.array_equal(ours, official):
            bad.append(os.path.basename(p))
    print(json.dumps({'checked': len(paths), 'mismatch': len(bad), 'examples': bad[:5]}))
    return 1 if bad else 0


def prepare(root, case, shear):
    """症例を読み、指定があれば斜めに積み直して返す。"""
    data, row, col, origin, spacing = load(os.path.join(root, 'volumes', case))
    truth = load(os.path.join(root, 'masks', case))[0]
    shift = shifts_for(data.shape, spacing, shear)
    if shear:
        data = shear_slices(data, shift, ic.AIR_HU)
        truth = shear_slices(truth, shift, 0, nearest=True)
    return data, np.rint(truth).astype(np.uint8), row, col, origin, spacing, shift


def score_classes(pred, truth, spacing):
    voxel_ml = float(np.prod(spacing)) / 1000
    out = {}
    for v, name in NAMES.items():
        p, t = pred == v, truth == v
        total = int(p.sum()) + int(t.sum())
        out[name] = {'dice': (2 * int((p & t).sum()) / total) if total else None,
                     'predMl': float(p.sum()) * voxel_ml, 'truthMl': float(t.sum()) * voxel_ml}
    return out


def export(root, case, out, shear):
    data, _, row, col, origin, spacing, shift = prepare(root, case, shear)
    os.makedirs(os.path.join(out, 'dcm'), exist_ok=True)
    zipfile.ZipFile(io.BytesIO(to_zip(data, row, col, origin, spacing, shift))).extractall(os.path.join(out, 'dcm'))
    with open(os.path.join(out, 'case.json'), 'w', encoding='utf-8') as f:
        json.dump({'case': case, 'shear': shear}, f)
    return 0


def score(root, out, seg_path):
    """SEG の画素を、患者座標（ImagePositionPatient）で元の格子へ戻して正解と比べる。"""
    import pydicom

    meta = json.load(open(os.path.join(out, 'case.json'), encoding='utf-8'))
    _, truth, row, col, origin, spacing, shift = prepare(root, meta['case'], meta['shear'])
    normal = np.cross(row, col)
    seg = pydicom.dcmread(seg_path)
    frames = seg.pixel_array.reshape((-1, seg.Rows, seg.Columns))
    numbers = {int(s.SegmentNumber): str(s.SegmentLabel).split()[0] for s in seg.SegmentSequence}
    value = {name: v for v, name in NAMES.items()}
    pred = np.zeros(truth.shape, np.uint8)
    worst = 0.0
    for frame, groups in zip(frames, seg.PerFrameFunctionalGroupsSequence):
        ipp = np.array(groups.PlanePositionSequence[0].ImagePositionPatient, float)
        k = int(round(float(np.dot(ipp - origin, normal)) / spacing[2]))
        expected = origin + k * spacing[2] * normal + shift[k] * spacing[1] * col
        worst = max(worst, float(np.linalg.norm(ipp - expected)))
        label = numbers[int(groups.SegmentIdentificationSequence[0].ReferencedSegmentNumber)]
        pred[k][frame > 0] = value[label]
    result = {'case': meta['case'], 'shear': meta['shear'], 'segPositionErrorMm': worst,
              'classes': score_classes(pred, truth, spacing)}
    print(json.dumps(result))
    return 0 if worst < 0.01 else 1


def run(root, case, out, shear, correction):
    data, truth, row, col, origin, spacing, shift = prepare(root, case, shear)
    os.makedirs(os.path.join(out, 'inputs'), exist_ok=True)
    with open(os.path.join(out, 'inputs', '0.zip'), 'wb') as f:
        f.write(to_zip(data, row, col, origin, spacing, shift))
    if not correction:
        ic.correct_tilt = lambda vol, geom: (vol, {'sj': np.zeros(len(vol)), 'si': np.zeros(len(vol)),
                                                   'shape': vol.shape[1:], 'min': (0.0, 0.0)})
    started, cwd = time.time(), os.getcwd()
    os.chdir(out)
    try:
        ic.main({})
        meta = json.load(open('outputs/labels.json', encoding='utf-8'))
        pred = np.load('outputs/labels.npy')
    finally:
        os.chdir(cwd)
    result = {'case': case, 'shear': shear, 'correction': correction, 'seconds': round(time.time() - started),
              'device': meta['device'], 'tilt': meta['tilt'], 'classes': score_classes(pred, truth, spacing)}
    with open(os.path.join(out, 'result.json'), 'w', encoding='utf-8') as f:
        json.dump(result, f, indent=1)
    print(json.dumps(result))
    return 0


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest='cmd', required=True)
    a = sub.add_parser('check-input')
    a.add_argument('dataset')
    a.add_argument('--limit', type=int, default=None)
    c = sub.add_parser('export')
    c.add_argument('dataset')
    c.add_argument('case')
    c.add_argument('out')
    c.add_argument('--shear', type=float, default=0.0)
    d = sub.add_parser('score')
    d.add_argument('dataset')
    d.add_argument('out')
    d.add_argument('seg')
    b = sub.add_parser('run')
    b.add_argument('dataset')
    b.add_argument('case')
    b.add_argument('out')
    b.add_argument('--shear', type=float, default=0.0)
    b.add_argument('--no-correction', action='store_true')
    args = ap.parse_args()
    if args.cmd == 'check-input':
        return check_input(args.dataset, args.limit)
    if args.cmd == 'export':
        return export(args.dataset, args.case, args.out, args.shear)
    if args.cmd == 'score':
        return score(args.dataset, args.out, args.seg)
    return run(args.dataset, args.case, os.path.abspath(args.out), args.shear, not args.no_correction)


if __name__ == '__main__':
    raise SystemExit(main())
