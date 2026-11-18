import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const ids = ["carry", "restart", "locked", "expert"];
const arms = ids.map((id, i) => ({ id, role: ["inherited", "reset", "frozen", "reference"][i] }));
const costs = (work: number | null) => Object.fromEntries(ids.map(id => [id, { work }]));
const passed = (a: boolean | null, b: boolean | null, c: boolean | null, d: boolean | null) =>
  Object.fromEntries(ids.map((id, i) => [id, [a, b, c, d][i]]));
function packets() {
  const rounds = ["a", "b"].map(id => ({ id, tasks: [{ id, cohortSha256: sha("input " + id), stratum: id }] }));
  const protocol = { schemaVersion: 1, arms, costUnits: ["work"], rounds };
  const observations = { schemaVersion: 1, protocolSha256: sha(JSON.stringify(protocol)), setupCosts: costs(1),
    rounds: [{ id: "b", costs: costs(null), outcomes: [{ id: "b", passed: passed(true, false, true, null) }] },
      { id: "a", costs: costs(3), outcomes: [{ id: "a", passed: passed(false, false, false, true) }] }] };
  return { protocol, observations };
}
function invoke(protocol: unknown, observations: unknown, overrideProtocolHash?: string, overrideObservationsHash?: string) {
  const dir = mkdtempSync(join(tmpdir(), "ta-method-compare-"));
  try {
    const p = typeof protocol === "string" ? protocol : JSON.stringify(protocol);
    const o = typeof observations === "string" ? observations : JSON.stringify(observations);
    writeFileSync(join(dir, "p.json"), p);
    writeFileSync(join(dir, "o.json"), o);
    return spawnSync(process.execPath, [cli, "method-compare", "p.json", overrideProtocolHash ?? sha(p),
      "o.json", overrideObservationsHash ?? sha(o)], { cwd: dir, encoding: "utf8" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("a learning method can beat reset, tie freezing and still have no demonstrated advantage on the expert", () => {
  const { protocol, observations } = packets();
  const run = invoke(protocol, observations);
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.deepEqual(report.comparisons.restart.pooled.net, { lower: 1, upper: 1, direction: "ahead" });
  assert.deepEqual(report.comparisons.locked.pooled.net, { lower: 0, upper: 0, direction: "tie" });
  assert.deepEqual(report.comparisons.expert.pooled.net, { lower: -1, upper: 0, direction: "undetermined" });
  assert.deepEqual(report.comparisons.expert.byRound.map((round: { id: string }) => round.id), ["a", "b"]);
  assert.deepEqual(report.costs.carry.work, { setup: 1, rounds: null, total: null, knownSubtotal: 4, missingEntries: 1 });
});

test("registration binds both files, every method and every task across rounds", () => {
  const { protocol, observations } = packets();
  const reject = (p: typeof protocol, o: typeof observations, why: RegExp) => {
    o.protocolSha256 = sha(JSON.stringify(p));
    const result = invoke(p, o);
    assert.equal(result.status, 2, result.stderr); assert.match(result.stderr, why);
  };
  const repeated = structuredClone(protocol);
  repeated.rounds[1].tasks[0].cohortSha256 = repeated.rounds[0].tasks[0].cohortSha256;
  reject(repeated, structuredClone(observations), /duplicate.*cohort/i);
  const otherRound = structuredClone(observations);
  otherRound.rounds[0].outcomes[0].id = "a";
  reject(protocol, otherRound, /missing registered outcome/i);
  const incomplete = structuredClone(observations);
  delete incomplete.rounds[0].outcomes[0].passed.expert;
  reject(protocol, incomplete, /missing fields/i);
  const wrongRole = structuredClone(protocol);
  wrongRole.arms[2].role = "reference";
  reject(wrongRole, structuredClone(observations), /frozen/i);
  assert.match(invoke(protocol, observations, sha("other")).stderr, /protocol digest mismatch/i);
  assert.match(invoke(protocol, observations, undefined, sha("other")).stderr, /observations digest mismatch/i);
  assert.match(invoke(protocol, { ...observations, protocolSha256: sha("other") }).stderr, /bound to this protocol/i);
  const duplicateKey = JSON.stringify(observations).replace('"carry":true', '"carry":false,"carry":true');
  assert.match(invoke(protocol, duplicateKey).stderr, /duplicate JSON member/i);
});

test("empty rounds, subgroup effects and incomplete or overflowing costs are explicit", () => {
  const { protocol, observations } = packets();
  protocol.rounds.push({ id: "empty", tasks: [] });
  observations.rounds.push({ id: "empty", costs: costs(0), outcomes: [] });
  observations.protocolSha256 = sha(JSON.stringify(protocol));
  const run = invoke(protocol, observations);
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.equal(result.stratumSource, "protocol");
  assert.equal(result.comparisons.restart.byRound.at(-1).net.direction, "undetermined");
  assert.deepEqual(result.comparisons.restart.equalStratumNetRate, { lower: 0.5, upper: 0.5 });
  assert.deepEqual(result.comparisons.expert.witnesses, { fixed: [], regressed: ["a"], unresolved: ["b"], uncertainNet: ["b"] });
  observations.setupCosts.carry.work = Number.MAX_SAFE_INTEGER;
  assert.match(invoke(protocol, observations).stderr, /integer range/i);
});
