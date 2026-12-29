// @ts-check
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import { embed } from "./scripts/embed.mjs";
import * as ui from "./ui.js";

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), "utf8");

test("ui.js の Python は python/ich_compute.py と同じ", () => {
  const src = read("./ui.js");
  assert.equal(src, embed(src, read("./python/ich_compute.py")), "node scripts/embed.mjs を実行してください");
  assert.ok(Buffer.byteLength(ui.buildScript()) < 64 * 1024, "runJob のコードは 64KB まで");
  assert.ok(!ui.PY.includes("@@"), "置き換え忘れがある");
});

function npy(shape, data, descr = "|u1") {
  let header = `{'descr': '${descr}', 'fortran_order': False, 'shape': (${shape.join(", ")},), }`;
  header += " ".repeat(63 - ((10 + header.length) % 64)) + "\n";
  return Uint8Array.from([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 1, 0, header.length & 255, header.length >> 8, ...Buffer.from(header), ...data]);
}

test("parseNpy は uint8 だけを受け、長さが合わなければ止まる", () => {
  assert.deepEqual([...ui.parseNpy(npy([1, 2, 2], [0, 1, 2, 3])).data], [0, 1, 2, 3]);
  assert.throws(() => ui.parseNpy(npy([1, 2, 2], [0, 1, 2])), /npy-length/);
  assert.throws(() => ui.parseNpy(npy([1], [0, 0], "<u2")), /npy-dtype/);
  assert.ok(ui.checkLabels([0, 1, 2, 3]));
  assert.ok(!ui.checkLabels([0, 4]));
});

/** 2x2x3。k が 1 進むと y も 0.5 mm ずれる（チルト）。 */
function volume() {
  const step = [0, 0.5, 5];
  // index = [i, j - 0.1*k (1 ボクセル = 1mm の y), k]
  return { dims: /** @type {[number, number, number]} */ ([2, 2, 3]), worldToIndex: [1, 0, 0, 0, 0, 1, -0.1, 0, 0, 0, 0.2, 0, 0, 0, 0, 1], step };
}

test("mapSlices は位置で対応づける。傾いた並びも、逆順も扱う", () => {
  const vol = volume();
  const g = { row: [1, 0, 0], col: [0, 1, 0], spacing: [5, 1, 1], positions: [0, 1, 2].map((k) => [0, 0.5 * k, 5 * k]) };
  const r = ui.mapSlices(g, [3, 2, 2], vol);
  assert.ok(r.ok);
  assert.deepEqual([.../** @type {any} */ (r).kMap], [0, 1, 2]);
  const rev = ui.mapSlices({ ...g, positions: [...g.positions].reverse() }, [3, 2, 2], vol);
  assert.deepEqual([.../** @type {any} */ (rev).kMap], [2, 1, 0]);
  // 負例: ずれの向きが逆なら合わない
  assert.ok(!ui.mapSlices({ ...g, positions: g.positions.map(([x, y, z]) => [x, -y, z]) }, [3, 2, 2], vol).ok);
  assert.ok(!ui.mapSlices(g, [3, 2, 3], vol).ok);
  assert.deepEqual([...ui.reorderLabels(Uint8Array.of(1, 1, 2, 2, 3, 3), Int32Array.of(2, 1, 0), 2)], [3, 3, 2, 2, 1, 1]);
});

test("summarize は無い分類を 0 mL にし、ICH が 0 なら比を出さない", () => {
  const s = ui.summarize([{ label: 2, volumeMl: 3, voxelCount: 30, stats: { mean: 60 } }, { label: 3, volumeMl: 4, voxelCount: 40 }]);
  assert.deepEqual(s.rows.map((r) => r.volumeMl), [0, 3, 4]);
  assert.equal(s.bloodMl, 3);
  assert.equal(s.pheToIch, null);
  const t = ui.summarize([{ label: 1, volumeMl: 10, voxelCount: 1, centroidLps: [1, 2, 3], stats: { mean: 65.25 } }, { label: 3, volumeMl: 5, voxelCount: 1 }]);
  assert.equal(t.pheToIch, 0.5);
  const csv = ui.toCsv(t, { model: "m", weightsSha256: "ab", seriesLabel: "s", tiltDeg: 0 });
  assert.match(csv, /ICH,10\.0000,65\.3,1,1\.0,2\.0,3\.0/);
  assert.match(csv, /IVH,0\.0000,,0,,,/);
  assert.deepEqual(ui.srGroups(t, { seriesUid: "u" }).map((g) => g.trackingId), ["ICH", "PHE"]);
});

test("peakSlice は出血の多いスライスを選ぶ", () => {
  const d = Uint8Array.from([3, 3, 3, 0, /* k1 */ 1, 1, 0, 0, /* k2 */ 1, 3, 3, 3]);
  assert.equal(ui.peakSlice(d, [2, 2, 3]), 1);
  assert.equal(ui.peakSlice(new Uint8Array(8), [2, 2, 2]), null);
  assert.equal(ui.peakSlice(Uint8Array.of(0, 0, 3, 0), [1, 2, 2]), 1);
});

test("ライセンスの確認前は、AI ツールは画像を送らない", async () => {
  let sent = false;
  const host = { getTargets: () => [{ kind: "image", modality: "CT" }], compute: { runJob: async () => { sent = true; } } };
  const r = await ui.toolRun(host);
  assert.equal(r.reason, "license-not-acknowledged");
  assert.equal("error" in r, false); // 本体が落とす項目は使わない
  assert.equal(sent, false);
});

test("plugin.json のツール名は実装と一致する", () => {
  const m = JSON.parse(read("./plugin.json"));
  assert.deepEqual(m.aiTools.map((t) => t.name).sort(), Object.keys(ui.aiTools).sort());
});

/** 画面の煙テスト用の最小の DOM。 */
function fakeDom() {
  const make = (tag) => ({
    tag, dataset: {}, style: {}, children: [], listeners: {}, textContent: "", disabled: false, checked: false,
    append(...c) { this.children.push(...c); },
    replaceChildren(...c) { this.children = c; this.textContent = ""; },
    addEventListener(n, f) { this.listeners[n] = f; },
    querySelectorAll() { return this.children.filter((c) => c.tag === "button"); },
  });
  const find = (node, id) => {
    if (node?.dataset?.testid === id) return node;
    for (const c of node?.children ?? []) { const hit = find(c, id); if (hit) return hit; }
    return null;
  };
  return { make, find };
}

test("画面: 確認して実行すると表が出て、ROI に読み込み、最大のスライスへ移動する", async () => {
  const dom = fakeDom();
  const g = /** @type {any} */ (globalThis);
  g.window = {};
  g.document = { createElement: dom.make };
  const store = new Map();
  g.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const root = dom.make("div");
  const data = Float32Array.from({ length: 12 }, (_, i) => i);
  const calls = { shown: null, goTo: null, job: null };
  const enc = (o) => new TextEncoder().encode(JSON.stringify(o));
  const host = {
    getTargets: () => [{ kind: "image", tileId: "t", studyUid: "a", seriesUid: "b", modality: "CT", seriesLabel: "head", sliceCount: 3 }],
    notify: () => {},
    openWindow: () => ({ container: root, onClose: () => {}, setCloseGuard: () => {} }),
    loadVolume: async () => ({ dims: [2, 2, 3], data, ipp: [0, 0, 0], iop: [1, 0, 0, 0, 1, 0], sliceStep: [0, 0, 5], spacing: [1, 1, 5],
      indexToWorld: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 5, 0, 0, 0, 0, 1], worldToIndex: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0.2, 0, 0, 0, 0, 1] }),
    compute: {
      runJob: async (req) => {
        calls.job = req;
        const files = {
          "labels.json": enc({ weightsSha256: "a".repeat(64), nnunet: "2.8.1", device: "cuda", gpu: "T4", stages: { done: 1 }, tilt: { degrees: 0, corrected: false, maxShiftMm: 0 },
            geometry: { row: [1, 0, 0], col: [0, 1, 0], spacing: [5, 1, 1], positions: [[0, 0, 0], [0, 0, 5], [0, 0, 10]] } }),
          "labels.npy": npy([3, 2, 2], [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 3, 0]),
        };
        return { ok: true, status: "ok", readFile: async (n) => files[n] };
      },
    },
    measureLabels: () => [{ label: 1, volumeMl: 0.01, voxelCount: 2, stats: { mean: 9 }, centroidLps: [0, 0, 10] }, { label: 3, volumeMl: 0.005, voxelCount: 1 }],
    showLabelVolume: async (_t, req) => { calls.shown = req; return { ok: true, segmentationId: "s1", segmentCount: 2 }; },
    getPixelData: async () => ({ rows: 2, cols: 2, data: data.subarray(0, 4) }),
    goTo: (_t, p) => { calls.goTo = p; },
  };
  await ui.activate(host);
  const run = dom.find(root, "ich-run");
  assert.equal(run.disabled, true, "ライセンスの確認前は押せない");
  const ack = dom.find(root, "ich-license-ack");
  ack.checked = true;
  ack.listeners.change();
  assert.equal(run.disabled, false);
  await run.listeners.click();
  assert.equal(g.window.__ichState.error, undefined);
  assert.equal(calls.job.inputs[0].format, "dicom-zip");
  assert.ok(dom.find(root, "ich-row-ICH") && dom.find(root, "ich-save-seg"));
  assert.deepEqual(calls.shown.table.map((x) => x.label), ["ICH", "PHE"]);
  assert.deepEqual(calls.goTo, { sliceIndex: 2 });
  assert.equal(run.disabled, false, "終わったらまた押せる");
});
