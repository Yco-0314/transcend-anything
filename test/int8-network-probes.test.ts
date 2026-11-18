import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { exportInt8Probes, replayInt8Probes } from "../src/int8-network-probes.ts";
import { catalogOf } from "../src/probe-input.ts";
import { planProbe } from "../src/probe-planner.ts";

const layer = { weights: [[1]], bias: [0], inputZeroPoint: 0, outputZeroPoint: 0, multipliers: [1073741824],
  rightShifts: [1], activationMin: -128, activationMax: 127 };
const network = { schemaVersion: 1, rounding: "infer", layout: "dense", layers: [layer], inputs: [[1]], expected: [[99]] };
const request = { schemaVersion: 1, family: "quantized example",
  probes: [{ id: "__proto__", input: [1], cost: 7 }, { id: "same", input: [0], cost: 1 }] };
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

async function workspace(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "ta-network-probes-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return {
    dir,
    networkPath: join(dir, "source.json"),
    requestPath: join(dir, "experiments.json"),
    async generate(packet: unknown = network, experiments: unknown = request) {
      await writeFile(join(dir, "source.json"), JSON.stringify(packet));
      await writeFile(join(dir, "experiments.json"), JSON.stringify(experiments));
      return exportInt8Probes(dir, join(dir, "source.json"), join(dir, "experiments.json"));
    },
  };
}

test("an exported int8 catalog drives a real probe plan independently of the network packet's expected labels", async t => {
  const w = await workspace(t);
  const result = await w.generate();
  const bytes = await readFile(join(result.runDirectory, "catalog.json"));
  assert.equal(result.catalogSha256, sha(bytes));
  const { catalog, family } = catalogOf(bytes);
  assert.equal(family, request.family);
  assert.deepEqual(catalog, { candidates: ["s", "d"], probes: [
    { id: "__proto__", cost: 7, outcomes: ["[0]", "[1]"] }, { id: "same", cost: 1, outcomes: ["[0]", "[0]"] },
  ] });
  const plan = planProbe(catalog, [], [0, 0], "balanced", 7);
  assert.equal(plan.next?.probe, "__proto__");
  assert.equal(planProbe(catalog, [{ probe: "__proto__", outcome: "[1]" }], [0, 0], "learned", 7).status, "identified");
  assert.equal(result.report.coefficientEvaluations, 4);
});

test("fixed layers retain their position in stable candidate IDs even when the requested inputs separate none of them", async t => {
  const w = await workspace(t);
  const fixed = { ...layer, rounding: "double-rounding" };
  const partial = await w.generate({ ...network, inferenceScope: "per-layer", layers: [layer, fixed, layer] },
    { ...request, probes: [{ id: "zero", input: [0], cost: 1 }] });
  const { catalog } = catalogOf(await readFile(join(partial.runDirectory, "catalog.json")));
  assert.deepEqual(catalog.candidates, ["sds", "dds", "sdd", "ddd"]);
  assert.deepEqual(catalog.probes[0].outcomes, ["[0]", "[0]", "[0]", "[0]"]);
  const locked = await w.generate({ ...network, layers: [fixed, { ...layer, rounding: "single-rounding" }] });
  const one = catalogOf(await readFile(join(locked.runDirectory, "catalog.json"))).catalog;
  assert.deepEqual(one.candidates, ["ds"]);
  assert.equal(planProbe(one, [], [0], "balanced", 0).status, "identified");
});

test("export requires per-layer inference and refuses labels or previous layer calibration that it cannot carry forward", async t => {
  const w = await workspace(t);
  for (const [packet, reason] of [
    [{ ...network, rounding: "single-rounding" }, /infer/],
    [{ ...network, inferenceScope: "uniform-default" }, /per-layer/],
    [{ ...network, layerExamples: [null] }, /layerExamples.*(calibrat|fix|pin)/i],
  ] as const) await assert.rejects(w.generate(packet), reason);
  await assert.rejects(w.generate(network, { ...request, probes: [{ ...request.probes[0], expected: [0] }] }), /field/i);
  await assert.rejects(w.generate(network, { ...request, probes: [request.probes[0], request.probes[0]] }), /duplicate/i);
  await assert.rejects(w.generate(network, { ...request, family: "" }), /family/i);
  await assert.rejects(w.generate(network, { ...request, probes: [{ id: "a", input: [128], cost: 1 }] }), /input/i);
  await assert.rejects(w.generate(network, { ...request, probes: [{ id: "a", input: [0], cost: 0 }] }), /cost/i);
  await assert.rejects(w.generate(network, { ...request, probes: [{ id: "a", input: [0, 0], cost: 1 }] }), /length/i);
  const exact = JSON.stringify(request).replace('"cost":7', '"cost":7.00000000000000000001');
  await writeFile(w.requestPath, exact);
  await assert.rejects(exportInt8Probes(w.dir, w.networkPath, w.requestPath), /rounding|integer/i);
  await writeFile(w.requestPath, JSON.stringify(request).replace('"cost":7', '"cost":7,"cost":7'));
  await assert.rejects(exportInt8Probes(w.dir, w.networkPath, w.requestPath), /duplicate/i);
  await assert.rejects(readFile(join(w.dir, "runs")), { code: "ENOENT" });
});

test("enumeration refuses more than 64 profiles or more than the work budget without storing a partial catalog", async t => {
  const w = await workspace(t);
  await assert.rejects(w.generate({ ...network, layers: Array(7).fill(layer) }), /profile limit/i);
  const width = 17;
  const v = Array<number>(width).fill(0);
  const large = { ...layer, weights: Array.from({length: width}, () => v), bias: v,
    multipliers: Array<number>(width).fill(1073741824), rightShifts: v };
  const packet = { ...network, layers: Array(6).fill(large), inputs: [v], expected: [v] };
  const experiments = { ...request, probes: Array.from({length: 19}, (_, i) => ({ id: String(i), cost: 1, input: v })) };
  await assert.rejects(w.generate(packet, experiments), /work limit/i);
  await assert.rejects(readFile(join(w.dir, "runs")), { code: "ENOENT" });
});

test("a computation can fit its work allowance and still exceed the downstream catalog's byte limit", async t => {
  const w = await workspace(t);
  const width = 256;
  const outputs = Array<number>(width).fill(-128);
  const wide = { ...layer, weights: outputs.map(() => [0]), bias: outputs.map(() => 0),
    multipliers: outputs.map(() => 1), rightShifts: outputs.map(() => 0), activationMax: -128 };
  const packet = { ...network, layers: [layer, layer, layer, layer, layer, wide], expected: [outputs] };
  const probes = Array.from({length:120}, (_, i) => ({ id: String(i), cost: 1, input: [0] }));
  assert.ok(probes.length * 64 * (width + 5) < 2097152);
  await assert.rejects(w.generate(packet, { ...request, probes }), /catalog byte/i);
  await assert.rejects(readFile(join(w.dir, "runs")), { code: "ENOENT" });
});

test("a relocated archive replays independently and binds both original inputs even if their predictions agree", async t => {
  const w = await workspace(t);
  const a = await w.generate();
  const retry = await w.generate();
  assert.equal(retry.receiptSha256, a.receiptSha256);
  const other = await w.generate({ ...network, expected: [[55]] });
  assert.equal(other.catalogSha256, a.catalogSha256);
  assert.notEqual(other.receiptSha256, a.receiptSha256);
  const moved = join(w.dir, "portable");
  await rename(a.runDirectory, moved);
  await rm(w.networkPath);
  await rm(w.requestPath);
  assert.deepEqual(await replayInt8Probes(moved, a.receiptSha256), { ...a, runDirectory: moved });
  await assert.rejects(replayInt8Probes(moved, a.catalogSha256), /receipt/i);
  for (const name of ["packet.json", "request.json", "catalog.json", "receipt.json"]) {
    const file = join(moved, name);
    const saved = await readFile(file);
    await writeFile(file, Buffer.concat([saved, Buffer.from(" ")]));
    await assert.rejects(replayInt8Probes(moved, a.receiptSha256), /differ|budget/i);
    await writeFile(file, saved);
  }
  assert.deepEqual(await replayInt8Probes(moved, a.receiptSha256), { ...a, runDirectory: moved });
});
