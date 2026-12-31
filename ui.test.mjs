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

test("失敗の理由は表示言語の文になる", () => {
  assert.match(ui.explain("operation-4", "ja"), /もう一度実行.*operation-4/);
  assert.match(ui.explain("operation-4", "en"), /run again.*operation-4/i);
  assert.equal(ui.explain("mystery-code", "en"), "mystery-code");
  assert.match(ui.explainRemote("Refused", "not-axial: 軸位断だけ", "en"), /axial.*not-axial/);
  assert.match(ui.explainRemote("Refused", 'missing-packages: 足りません。次のコマンドで入れてください: "/usr/bin/python3" -m pip install nibabel', "en"),
    /\n"\/usr\/bin\/python3" -m pip install nibabel$/);
  assert.equal(ui.explainRemote("MemoryError", "boom", "en"), "MemoryError: boom");
  for (const [code, text] of Object.entries(ui.MESSAGES.en.errors)) {
    assert.ok(ui.MESSAGES.ja.errors[code], code);
    assert.doesNotMatch(text, /[぀-ヿ一-鿿]/);
  }
  assert.deepEqual(Object.keys(ui.MESSAGES.ja).sort(), Object.keys(ui.MESSAGES.en).sort());
  assert.deepEqual(Object.keys(ui.MESSAGES.ja.stages).sort(), Object.keys(ui.MESSAGES.en.stages).sort());
});

test("計算機の進み具合は段階の名前になる", () => {
  const at = (p) => 0.2 + 0.75 * p; // 本体の割合
  assert.equal(ui.stageOf(0.1, "upload").key, "upload");
  assert.equal(ui.stageOf(at(0.02), "setup").key, "packages");
  assert.deepEqual(ui.stageOf(at(0.15), "packages"), { key: "weights", pct: 0 });
  assert.deepEqual(ui.stageOf(at(0.15 + 0.35 * 0.5), "weights"), { key: "weights", pct: 50 });
  assert.equal(ui.stageOf(at(0.5), "weights").key, "preprocess");
  assert.equal(ui.stageOf(at(0.55), "prepared").key, "infer");
  assert.equal(ui.stageOf(at(0.9), "inferred").key, "fetch");
  assert.equal(ui.stageOf(0.5, "queued"), null);
});

test("peakSlice は分類を指定できる", () => {
  const d = Uint8Array.from([3, 3, 3, 0, 1, 1, 0, 0, 2, 3, 0, 0]);
  assert.equal(ui.peakSlice(d, [2, 2, 3], 3), 0);
  assert.equal(ui.peakSlice(d, [2, 2, 3], 1), 1);
  assert.equal(ui.peakSlice(d, [2, 2, 3], 2), 2);
  assert.equal(ui.peakSlice(new Uint8Array(8), [2, 2, 2], 1), null);
});

const JAPANESE = /[぀-ヿ一-鿿]/;
/** 画面の中の文（textContent・title・素の文字列の子）を全部集める。 */
function textsOf(node) {
  if (typeof node === "string") return [node];
  return [node.textContent, node.title, ...(node.children ?? []).flatMap(textsOf)].filter(Boolean);
}

/** 画面を開いて確認して実行する。 */
async function runScreen(locale, jobOutcome) {
  const dom = fakeDom();
  const g = /** @type {any} */ (globalThis);
  g.window = {};
  g.document = { createElement: dom.make };
  const store = new Map();
  g.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const root = dom.make("div");
  const data = Float32Array.from({ length: 12 }, (_, i) => i);
  const calls = { shown: null, goTo: null, job: null, minimized: 0, size: null };
  const enc = (o) => new TextEncoder().encode(JSON.stringify(o));
  const host = {
    locale,
    getTargets: () => [{ kind: "image", tileId: "t", studyUid: "a", seriesUid: "b", modality: "CT", seriesLabel: "head", sliceCount: 3 }],
    notify: () => {},
    openWindow: (o) => { calls.size = [o.width, o.height]; return { container: root, onClose: () => {}, setCloseGuard: () => {}, minimize: () => { calls.minimized++; } }; },
    loadVolume: async () => ({ dims: [2, 2, 3], data, ipp: [0, 0, 0], iop: [1, 0, 0, 0, 1, 0], sliceStep: [0, 0, 5], spacing: [1, 1, 5],
      indexToWorld: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 5, 0, 0, 0, 0, 1], worldToIndex: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0.2, 0, 0, 0, 0, 1] }),
    compute: {
      runJob: async (req, o) => {
        calls.job = req;
        if (jobOutcome) return jobOutcome;
        o.onProgress(0.6, "prepared");
        const files = {
          "labels.json": enc({ weightsSha256: "a".repeat(64), nnunet: "2.8.1", device: "cuda", gpu: "T4", stages: { done: 1 }, tilt: { degrees: 0, corrected: false, maxShiftMm: 0 },
            geometry: { row: [1, 0, 0], col: [0, 1, 0], spacing: [5, 1, 1], positions: [[0, 0, 0], [0, 0, 5], [0, 0, 10]] } }),
          // k0 に PHE、k2 に ICH。IVH は無い
          "labels.npy": npy([3, 2, 2], [3, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0]),
        };
        return { ok: true, status: "ok", readFile: async (n) => files[n] };
      },
    },
    measureLabels: () => [{ label: 1, volumeMl: 0.01, voxelCount: 2, stats: { mean: 9 }, centroidLps: [0, 0, 10] }, { label: 3, volumeMl: 0.005, voxelCount: 1 }],
    showLabelVolume: async (_t, req) => { calls.shown = req; return { ok: true, segmentationId: "s1", segmentCount: 2 }; },
    getPixelData: async () => ({ rows: 2, cols: 2, data: data.subarray(0, 4) }),
    goTo: (_t, p) => { calls.goTo = p; },
  };
  if (locale === "tool") return { g, calls, host, store };
  await ui.activate(host);
  const get = (id) => dom.find(root, id);
  const run = get("ich-run");
  assert.equal(run.disabled, true, "ライセンスの確認前は押せない");
  assert.equal(get("ich-license").open, true, "確認前はライセンスを開いて見せる");
  const ack = get("ich-license-ack");
  ack.checked = true;
  ack.listeners.change();
  assert.equal(run.disabled, false);
  assert.equal(get("ich-license").open, false, "確認したら畳む");
  await run.listeners.click();
  return { g, root, get, calls, run };
}

test("画面: 実行すると表が出て、ROI に読み込み、最大のスライスへ移動する。行で分類ごとに移動する", async () => {
  const { g, root, get, calls, run } = await runScreen("ja");
  assert.equal(g.window.__ichState.error, undefined);
  assert.equal(calls.job.inputs[0].format, "dicom-zip");
  assert.ok(get("ich-row-ICH") && get("ich-save-seg") && get("ich-color-PHE"));
  assert.deepEqual(calls.shown.table.map((x) => x.label), ["ICH", "PHE"]);
  assert.deepEqual(calls.goTo, { sliceIndex: 2 });
  assert.equal(run.disabled, false, "終わったらまた押せる");
  await get("ich-go-PHE").listeners.click();
  assert.deepEqual(calls.goTo, { sliceIndex: 0 });
  await get("ich-go-ICH").listeners.click();
  assert.deepEqual(calls.goTo, { sliceIndex: 2 });
  assert.equal(get("ich-go-IVH").disabled, true, "0 mL の行は押せない");
  get("ich-view").listeners.click();
  assert.equal(calls.minimized, 1);
  assert.deepEqual(calls.size, [460, 600]);
  assert.match(textsOf(root).join("\n"), /脳内出血/);
});

test("画面: 英語の表示では日本語が 1 つも出ない。失敗はもう一度実行にできる", async () => {
  const ok = await runScreen("en");
  assert.match(textsOf(ok.root).join("\n"), /Intracerebral hemorrhage/);
  assert.deepEqual(textsOf(ok.root).filter((t) => JAPANESE.test(t)), []);
  const ng = await runScreen("en", { ok: false, error: "operation-4" });
  assert.match(ng.get("ich-status").textContent, /Failed: .*run again/i);
  assert.equal(ng.run.textContent, "Run again");
  assert.equal(ng.run.disabled, false);
  assert.deepEqual(textsOf(ng.root).filter((t) => JAPANESE.test(t)), []);
});

test("AI ツール: 確認済みなら実行して短い結果を返し、表示と移動もする", async () => {
  const { calls, host, store } = await runScreen("tool");
  store.set("vis-ich-ct.license-acknowledged.v1", "1");
  const r = await ui.toolRun(host);
  assert.equal(r.ok, true);
  assert.deepEqual(r.volumeMl, { ICH: 0, IVH: 0, PHE: 0 });
  assert.equal(r.shown, true);
  assert.deepEqual(calls.goTo, { sliceIndex: 2 });
  assert.doesNotMatch(r.note, JAPANESE); // 表示言語が ja でなければ英語
});
