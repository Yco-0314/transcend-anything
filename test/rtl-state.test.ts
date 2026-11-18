import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const example = new URL("../fixtures/logic/sequence-detector.json", import.meta.url);

async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "ta-rtl-state-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const call = (args: string[], code = 0) => {
    const result = spawnSync(process.execPath, [cli, "--workspace", root, ...args], { encoding: "utf8", timeout: 10_000 });
    assert.ifError(result.error);
    assert.equal(result.status, code, result.stderr || result.stdout);
    return code === 2 ? result.stderr : JSON.parse(result.stdout);
  };
  return { root, call };
}

test("reduces reachable states and state bits and replays both clocked modules independently of the source", async (t) => {
  const { root, call } = await workspace(t);
  const input = join(root, "machine.json");
  await writeFile(input, await readFile(example));
  const saved = call(["rtl-state-trial", input]);
  const { build, runDirectory } = saved;
  assert.equal(saved.status, "ready");
  assert.deepEqual(build.baseline, { declaredStates: 5, reachableStates: 4, stateBits: 3 });
  assert.deepEqual(build.candidate, { declaredStates: 2, reachableStates: 2, stateBits: 1 });
  assert.equal(build.proof.reachablePairs, 4);
  assert.equal(build.proof.checkedDataTransitions, 8);
  assert.equal(build.proof.checkedResetTransitions, 4);
  const candidate = await readFile(join(runDirectory, "candidate.sv"), "utf8");
  const baseline = await readFile(join(runDirectory, "baseline.sv"), "utf8");
  assert.match(candidate, /module ta_candidate\(/u);
  assert.match(baseline, /module ta_baseline\(/u);
  assert.match(candidate, /always @\(posedge clk\)/u);
  assert.match(candidate, /if \(reset\)/u);
  assert.equal(createHash("sha256").update(candidate).digest("hex"), build.candidateSha256);
  assert.equal(createHash("sha256").update(baseline).digest("hex"), build.baselineSha256);
  const copied = join(root, "portable");
  await rename(runDirectory, copied);
  await rm(input);
  assert.deepEqual(call(["rtl-state-replay", copied]).build, build);
  await writeFile(join(copied, "baseline.sv"), baseline + "\n");
  assert.match(call(["rtl-state-replay", copied], 2), /differs/u);
});

test("keeps states with equal immediate outputs when their successors distinguish later behavior", async (t) => {
  const { root, call } = await workspace(t);
  const path = join(root, "minimal.json");
  await writeFile(path, JSON.stringify({ schemaVersion: 1, resetState: "idle", states: [
    { id: "idle", transitions: [{ next: "warm", output: 0 }, { next: "idle", output: 0 }] },
    { id: "warm", transitions: [{ next: "armed", output: 0 }, { next: "idle", output: 0 }] },
    { id: "armed", transitions: [{ next: "armed", output: 0 }, { next: "idle", output: 1 }] },
  ] }));
  const report = call(["rtl-state-trial", path], 1);
  assert.equal(report.status, "rejected");
  assert.deepEqual(report.reasons, ["no-state-reduction"]);
  assert.equal(report.build.candidate.reachableStates, 3);
  await assert.rejects(readdir(join(root, "runs")), { code: "ENOENT" });
});

test("rejects an undefined target even in an unreachable state", async (t) => {
  const { root, call } = await workspace(t);
  const path = join(root, "invalid.json");
  const input = JSON.parse(await readFile(example, "utf8"));
  input.states.at(-1).transitions[0].next = "missing";
  await writeFile(path, JSON.stringify(input));
  assert.match(call(["rtl-state-trial", path], 2), /undefined state/u);
});
