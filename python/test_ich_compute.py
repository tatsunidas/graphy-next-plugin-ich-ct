"""合成の DICOM で、並べ方・チルト補正・向き・出力の検査を確かめる（患者データは使わない）。"""

import hashlib
import io
import os
import subprocess
import zipfile

import numpy as np
import pytest

pydicom = pytest.importorskip('pydicom')
nib = pytest.importorskip('nibabel')

import ich_compute as ic


def make_series(tilt_deg=0.0, n=16, ny=96, nx=80, dz=5.0, dx=1.0, dy=1.0, depths=None, iop=None):
    """患者座標に固定した立方体（80 HU）を持つ頭部もどき。tilt_deg でスライス面を傾ける。"""
    t = np.radians(tilt_deg)
    row = np.array([1.0, 0.0, 0.0])
    col = np.array([0.0, np.cos(t), -np.sin(t)])
    if iop is not None:
        row, col = np.array(iop[:3], float), np.array(iop[3:], float)
    normal = np.cross(row, col)
    depths = [k * dz for k in range(n)] if depths is None else depths
    base = np.array([-40.0, -48.0, 0.0])
    datasets = []
    for k, z in enumerate(depths):
        # ガントリーチルト: テーブルは患者の z に進む。面内の原点は col 方向にずれる
        ipp = base + (np.array([0.0, 0.0, z / normal[2]]) if abs(normal[2]) > 0.1 else z * normal)
        ii, jj = np.meshgrid(np.arange(nx), np.arange(ny))
        p = ipp[None, None, :] + ii[..., None] * row * dx + jj[..., None] * col * dy
        hu = np.where((np.abs(p[..., 0] - 5) < 12) & (np.abs(p[..., 1] + 3) < 14) & (np.abs(p[..., 2] - 40) < 16), 80, 30)
        ds = pydicom.Dataset()
        ds.file_meta = pydicom.dataset.FileMetaDataset()
        ds.file_meta.TransferSyntaxUID = pydicom.uid.ExplicitVRLittleEndian
        ds.file_meta.MediaStorageSOPClassUID = '1.2.840.10008.5.1.4.1.1.2'
        ds.file_meta.MediaStorageSOPInstanceUID = pydicom.uid.generate_uid()
        ds.SOPClassUID = '1.2.840.10008.5.1.4.1.1.2'
        ds.SOPInstanceUID = ds.file_meta.MediaStorageSOPInstanceUID
        ds.StudyInstanceUID, ds.SeriesInstanceUID = '1.2.3', '1.2.3.4'
        ds.Modality = 'CT'
        ds.Rows, ds.Columns = ny, nx
        ds.PixelSpacing = [dy, dx]
        ds.SliceThickness = dz
        ds.ImageOrientationPatient = [float(v) for v in np.concatenate([row, col])]
        ds.ImagePositionPatient = [round(float(v), 5) for v in ipp]
        ds.InstanceNumber = k + 1
        ds.SamplesPerPixel, ds.PhotometricInterpretation = 1, 'MONOCHROME2'
        ds.BitsAllocated, ds.BitsStored, ds.HighBit, ds.PixelRepresentation = 16, 16, 15, 1
        ds.RescaleSlope, ds.RescaleIntercept = 1, -1024
        ds.PixelData = (hu + 1024).astype(np.int16).tobytes()
        datasets.append(ds)
    return datasets


def to_zip(datasets):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w') as z:
        for i, ds in enumerate(reversed(datasets)):  # 順番に頼らないことも確かめる
            b = io.BytesIO()
            ds.save_as(b, enforce_file_format=True)
            z.writestr('%05d.dcm' % i, b.getvalue())
    return buf.getvalue()


def cube_world_error(vol, geom, offsets):
    """補正した格子で、明るい画素が患者座標の立方体の中にあるかを、直交格子の座標だけから数える。"""
    k, j, i = np.nonzero(vol > 60)
    mj, mi = offsets['min']
    origin = geom['positions'][0] + mi * geom['row'] * geom['dx'] + mj * geom['col'] * geom['dy']
    p = (origin + np.outer(i, geom['row'] * geom['dx']) + np.outer(j, geom['col'] * geom['dy'])
         + np.outer(k, geom['normal'] * geom['dz']))
    inside = (np.abs(p[:, 0] - 5) < 13.5) & (np.abs(p[:, 1] + 3) < 15.5) & (np.abs(p[:, 2] - 40) < 17.5)
    return 1.0 - inside.mean()


def test_straight_series_is_untouched():
    vol, geom = ic.read_series(to_zip(make_series()))
    info = ic.tilt_info(geom)
    assert not info['corrected'] and info['degrees'] < 0.01
    out, off = ic.correct_tilt(vol, geom)
    assert out is vol
    assert np.array_equal(ic.restore_labels((out > 60).astype(np.uint8), off), (vol > 60).astype(np.uint8))


@pytest.mark.parametrize('tilt', [23.0, -23.0, 12.5])
def test_tilt_correction_places_voxels_in_real_space(tilt):
    vol, geom = ic.read_series(to_zip(make_series(tilt)))
    assert ic.tilt_info(geom)['degrees'] == pytest.approx(abs(tilt), abs=0.05)
    out, off = ic.correct_tilt(vol, geom)
    assert out.shape[1] > vol.shape[1]
    assert cube_world_error(out, geom, off) < 0.02


def test_wrong_shift_sign_is_detected():
    """負例: ずれの符号を逆にすると、同じ検査が落ちる。"""
    vol, geom = ic.read_series(to_zip(make_series(23.0)))
    wrong = dict(geom)
    wrong['positions'] = np.stack([
        geom['positions'][0] + ((p - geom['positions'][0]) @ geom['normal']) * geom['normal']
        - (((p - geom['positions'][0]) @ geom['col']) * geom['col']) for p in geom['positions']])
    out, off = ic.correct_tilt(vol, wrong)
    assert cube_world_error(out, geom, off) > 0.1


@pytest.mark.parametrize('tilt', [23.0, -23.0])
def test_labels_return_to_original_slices(tilt):
    vol, geom = ic.read_series(to_zip(make_series(tilt)))
    out, off = ic.correct_tilt(vol, geom)
    lab = np.where(out > 55, 2, 0).astype(np.uint8)
    back = ic.restore_labels(lab, off)
    assert back.shape == vol.shape
    truth, got = vol > 55, back == 2
    assert 2 * (truth & got).sum() / (truth.sum() + got.sum()) > 0.97


def test_label_restore_keeps_values_in_range():
    vol, geom = ic.read_series(to_zip(make_series(23.0)))
    out, off = ic.correct_tilt(vol, geom)
    lab = np.zeros(out.shape, np.uint8)
    lab[5:8, 30:60, 20:40] = 1
    lab[5:8, 30:60, 40:60] = 3
    assert set(np.unique(ic.restore_labels(lab, off))) <= {0, 1, 3}


@pytest.mark.parametrize('kwargs,code', [
    (dict(depths=[0, 5, 10, 15, 25, 30, 35, 40, 45, 50]), 'uneven-spacing'),
    (dict(depths=[0, 5, 10, 10, 15, 20, 25, 30, 35]), 'duplicate-positions'),
    (dict(n=4), 'too-few-slices'),
])
def test_bad_series_are_refused(kwargs, code):
    with pytest.raises(ic.Refused, match=code):
        ic.read_series(to_zip(make_series(**kwargs)))


def test_non_axial_is_refused():
    _, geom = ic.read_series(to_zip(make_series(iop=[0, 1, 0, 0, 0, -1])))
    with pytest.raises(ic.Refused, match='not-axial'):
        ic.canonical_flips(geom)


def test_orientation_matches_dcm2niix(tmp_path):
    """学習データの作り方（dcm2niix）と同じ画素の並びになること。並びが違うと左右・前後が入れ替わる。"""
    sitk = pytest.importorskip('SimpleITK')
    dcm2niix = pytest.importorskip('dcm2niix')
    datasets = make_series()
    src = tmp_path / 'dcm'
    src.mkdir()
    for i, ds in enumerate(datasets):
        ds.save_as(str(src / ('%03d.dcm' % i)), enforce_file_format=True)
    subprocess.run([dcm2niix.bin, '-z', 'y', '-f', 'ref', '-o', str(tmp_path), str(src)], check=True,
                   capture_output=True)
    ref = sitk.GetArrayFromImage(sitk.ReadImage(str(tmp_path / 'ref.nii.gz')))
    vol, geom = ic.read_series(to_zip(datasets))
    ours_path = str(tmp_path / 'ours.nii.gz')
    ic.write_input(*ic.correct_tilt(vol, geom)[:1], geom, ic.correct_tilt(vol, geom)[1], ours_path)
    ours = sitk.ReadImage(ours_path)
    assert np.array_equal(sitk.GetArrayFromImage(ours), np.clip(ref, *ic.CLIP_HU))
    reference = sitk.ReadImage(str(tmp_path / 'ref.nii.gz'))
    assert np.allclose(ours.GetOrigin(), reference.GetOrigin(), atol=1e-3)
    assert np.allclose(ours.GetDirection(), reference.GetDirection(), atol=1e-4)
    assert np.allclose(ours.GetSpacing(), reference.GetSpacing(), atol=1e-4)


def test_read_output_rejects_bad_labels(tmp_path):
    def save(a):
        p = str(tmp_path / 'o.nii.gz')
        nib.save(nib.Nifti1Image(a.transpose(2, 1, 0), np.eye(4)), p)
        return p

    ok = np.zeros((3, 4, 5), np.uint8)
    ok[0, 0, 0] = 3
    assert ic.read_output(save(ok), ok.shape)[0, 0, 0] == 3
    for bad in (np.full((3, 4, 5), 4, np.uint8), np.full((3, 4, 5), 0.5, np.float32), np.full((3, 4, 5), -1, np.int16)):
        with pytest.raises(ic.Refused, match='bad-output'):
            ic.read_output(save(bad), (3, 4, 5))
    with pytest.raises(ic.Refused, match='bad-output'):
        ic.read_output(save(ok), (3, 4, 6))


def test_weights_must_match_pinned_hash(tmp_path):
    src = tmp_path / 'w.zip'
    with zipfile.ZipFile(src, 'w') as z:
        z.writestr(ic.MODEL_DIR + '/plans.json', '{}')
        z.writestr(ic.MODEL_DIR + '/dataset.json', '{}')
        for i in range(5):
            z.writestr(ic.MODEL_DIR + '/fold_%d/checkpoint_final.pth' % i, 'x')
    data = src.read_bytes()
    good = hashlib.sha256(data).hexdigest()
    cache = str(tmp_path / 'cache')
    with pytest.raises(ic.Refused, match='weights-mismatch'):
        ic.fetch_weights(cache, url=src.as_uri(), size=len(data), sha='0' * 64)
    results = ic.fetch_weights(cache, url=src.as_uri(), size=len(data), sha=good)
    assert os.path.exists(os.path.join(results, ic.MODEL_DIR, 'fold_4', 'checkpoint_final.pth'))
