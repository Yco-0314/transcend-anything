import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const layer = { weights: [[1]], bias: [0], inputZeroPoint: 0, outputZeroPoint: 0,
  multipliers: [1073741824], rightShifts: [1], activationMin: -128, activationMax: 127 };

test("an operator obtains a discriminating input before choosing a network rounding convention", async t => {
  const w = await mkdtemp(join(tmpdir(), "ta-network-cli-"));
  t.after(() => rm(w, { recursive: true, force: true }));
  const packet = { schemaVersion: 1, rounding: "infer", layout: "factored", layers: [layer], inputs: [[0]], expected: [[0]] };
  const path = join(w, "network.json");
  function call(args: string[], status: number) {
    const r = spawnSync(process.execPath, [cli, "--workspace", w, ...args], { encoding: "utf8", timeout: 20000 });
    assert.ifError(r.error);
    assert.equal(r.status, status, r.stderr || r.stdout);
    return status === 2 ? r.stderr : JSON.parse(r.stdout);
  }
  async function compile(value: unknown, status: number) {
    await writeFile(path, JSON.stringify(value));
    return call(["int8-network-compile", path], status);
  }
  const open = await compile(packet, 1);
  assert.equal(open.report.status, "ambiguous");
  const query = open.report.rounding.probe.witness;
  assert.notDeepEqual(query.single, query.double);
  assert(!((await readdir(open.runDirectory)).includes("network.c")));
  assert.deepEqual(call(["int8-network-replay", open.runDirectory, open.receiptSha256], 1), open);
  for (const [name, expected] of [["single-rounding", query.single], ["double-rounding", query.double]]) {
    const chosen = await compile({ ...packet, inputs: [[0], query.input], expected: [[0], expected] }, 0);
    assert.equal(chosen.report.rounding.selected, name);
    assert.equal(chosen.report.status, "passed");
    await rm(path);
    assert.deepEqual(call(["int8-network-replay", chosen.runDirectory, chosen.receiptSha256], 0), chosen);
    const file = join(chosen.runDirectory, "network.c");
    await writeFile(file, (await readFile(file, "utf8")).replace("ta_network(", "tampered_fn("));
    assert.match(call(["int8-network-replay", chosen.runDirectory, chosen.receiptSha256], 2), /differ|budget/i);
  }
  const bad = await compile({ ...packet, expected: [[20]] }, 1);
  assert.equal(bad.report.status, "failed");
  assert.equal(bad.report.rounding.selected, null);
  assert(!((await readdir(bad.runDirectory)).includes("network.c")));
  await writeFile(join(bad.runDirectory, "network.c"), "stale source");
  assert.match(call(["int8-network-replay", bad.runDirectory, bad.receiptSha256], 2), /unexpected|unqualified/i);
  const same = await compile({ ...packet, layers: [{ ...layer, weights: [[0]] }] }, 0);
  assert.equal(same.report.rounding.basis, "equivalent-on-scalar-domain");
  assert.equal(same.report.rounding.probe.tested, 256);
  const multiple = await compile({ ...packet, layers: [{ ...layer, weights: [[0,0]] }], inputs: [[0,0]] }, 1);
  assert.equal(multiple.report.status, "ambiguous");
  assert.equal(multiple.report.rounding.probe.exhaustive, false);
  const explicit = await compile({ ...packet, rounding:"double-rounding", inputs:[query.input], expected:[query.single] }, 1);
  assert.equal(explicit.report.status, "failed");
  assert.equal(explicit.report.assessments[0].verification.firstMismatch.output, 0);
});

test("layer observations can identify incompatible rounding conventions within a chain", async t => {
  const w = await mkdtemp(join(tmpdir(), "ta-mixed-rounding-"));
  t.after(() => rm(w, { recursive: true, force: true }));
  const file = join(w, "network.json");
  const packet = { schemaVersion: 1, rounding: "infer", layout: "direct", layers: [layer, layer],
    inputs: [[0],[4]], expected: [[0],[1]],
    layerExamples: [{ inputs: [[1]], expected: [[0]] }, { inputs: [[1]], expected: [[1]] }] };
  async function call(value: unknown, status: number) {
    await writeFile(file, JSON.stringify(value));
    const r = spawnSync(process.execPath, [cli, "--workspace", w, "int8-network-compile", file], { encoding: "utf8" });
    assert.equal(r.status, status, r.stderr || r.stdout);
    return status === 2 ? r.stderr : JSON.parse(r.stdout);
  }
  const mixed = await call(packet, 0);
  assert.deepEqual(mixed.report.network.layers.map(l => l.rounding), ["single-rounding", "double-rounding"]);
  assert.deepEqual(mixed.report.rounding.layerEvidence.map(l => l.compatible), [["single-rounding"], ["double-rounding"]]);
  assert.equal(mixed.report.rounding.basis, "layer-observations");
  assert.equal(mixed.report.assessments[0].defaultMode, null);
  assert.deepEqual(mixed.report.assessments[0].layerModes, ["single-rounding", "double-rounding"]);
  const conflict = await call({ ...packet, layerExamples: [null, { inputs:[[0]], expected:[[77]] }] }, 1);
  assert.equal(conflict.report.rounding.basis, "inconsistent-layer-observations");
  assert.equal(conflict.report.rounding.layerEvidence[0].layer, 1);
  assert.match(await call({ ...packet, layerExamples: [] }, 2), /layerExamples/);
});

test("the report attributes user-specified modes and distinguishes unknown mixed choices from contradictory answers", async t => {
  const w = await mkdtemp(join(tmpdir(), "ta-network-scope-"));
  t.after(() => rm(w, { recursive: true, force: true }));
  const f = join(w, "network.json");
  const packet = { schemaVersion: 1, rounding: "infer", layout: "direct", layers: [layer, layer] };
  async function build(value: unknown, status: number) {
    await writeFile(f, JSON.stringify(value));
    const r = spawnSync(process.execPath,[cli, "--workspace",w,"int8-network-compile",f],{ encoding:"utf8" });
    assert.equal(r.status,status,r.stderr || r.stdout);
    return JSON.parse(r.stdout).report;
  }
  const pinned = await build({...packet, layers:[{...layer,rounding:"single-rounding"},{...layer,rounding:"double-rounding"}],
    inputs:[[0]],expected:[[0]],layerExamples:[{inputs:[[0]],expected:[[0]]},null]},0);
  assert.equal(pinned.rounding.basis,"explicit-layers");
  assert.equal(pinned.rounding.layerEvidence[0].origin,"explicit");
  assert.deepEqual(pinned.rounding.layerEvidence[0].compatible,["single-rounding","double-rounding"]);
  const contradicted = await build({...packet,layers:[{...layer,rounding:"single-rounding"},layer],
    inputs:[[0]],expected:[[0]],layerExamples:[{inputs:[[1]],expected:[[1]]},null]},1);
  assert.equal(contradicted.rounding.basis,"layer-override-mismatch");
  const unknown = await build({...packet,inferenceScope:"uniform-default",inputs:[[-9],[-6]],expected:[[-1],[0]]},1);
  assert.equal(unknown.status,"ambiguous");
  assert.equal(unknown.rounding.basis,"needs-layer-observations");
  assert.equal(unknown.rounding.untestedMixedProfiles,true);
});
