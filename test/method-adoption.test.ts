import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const hash = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const roles = ["inherited", "reset", "frozen", "reference"];
const counts = (n: number | null) => Object.fromEntries(roles.map(id => [id, { calls: n }]));
const verdicts = (inherited: boolean | null, control: boolean | null) =>
  Object.fromEntries(roles.map(id => [id, id === "inherited" ? inherited : control]));

function study() {
  const controls = Object.fromEntries(roles.slice(1).map(id => [id, { minNetGain: 1, minWinningRounds: 1, maxExtraCost: { calls: 5 } }]));
  const policy = { schemaVersion: 1, minPassed: 2, minNonemptyRounds: 2, protectedTasks: ["a"],
    protectedStrata: [{ id: "small", minTasks: 1 }], maxTotalCost: { calls: 12 }, controls };
  const rounds = ["a", "b"].map(id => ({ id, tasks: [{ id, cohortSha256: hash(id), stratum: id === "a" ? "small" : "large" }] }));
  const protocol = { schemaVersion: 2, policySha256: "", arms: roles.map(role => ({ role, id: role })), rounds, costUnits: ["calls"] };
  const observations = { schemaVersion: 1, protocolSha256: "", setupCosts: counts(4),
    rounds: rounds.map(({ id }) => ({ id, costs: counts(2), outcomes: [{ id, passed: verdicts(true, false) }] })) };
  return { policy, protocol, observations };
}

function run({ policy, protocol, observations }: ReturnType<typeof study>, override?: string, option = true) {
  const directory = mkdtempSync(join(tmpdir(), "ta-method-adoption-"));
  try {
    const save = (name: string, data: unknown) => {
      const raw = JSON.stringify(data);
      writeFileSync(join(directory, name), raw);
      return hash(raw);
    };
    protocol.policySha256 = override ?? save("policy.json", policy);
    if (override) save("policy.json", policy);
    const p = save("p.json", protocol);
    observations.protocolSha256 = p;
    const o = save("o.json", observations);
    return spawnSync(process.execPath, [cli, "method-compare", "p.json", p, "o.json", o, ...(option ? ["--policy", "policy.json"] : [])],
      { cwd: directory, encoding: "utf8" });
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

test("method adoption requires the policy frozen in the protocol and counts preparation work", () => {
  const s = study();
  const initial = run(s);
  assert.equal(initial.status, 0, initial.stderr);
  assert.equal(JSON.parse(initial.stdout).decision.status, "met");
  s.observations.setupCosts.inherited.calls = 9;
  const costly = run(s);
  assert.equal(costly.status, 0, costly.stderr);
  assert.equal(JSON.parse(costly.stdout).decision.status, "unmet");
});

test("incomplete mandatory costs stay unknown, while a known violation takes precedence", () => {
  const s = study();
  s.observations.rounds[1].costs.inherited.calls = null;
  const incomplete = JSON.parse(run(s).stdout).decision;
  assert.equal(incomplete.status, "insufficient");
  assert.equal(incomplete.checks.find((x: { metric: string }) => x.metric === "total-cost").upper, null);
  s.observations.rounds[0].outcomes[0].passed.inherited = false;
  const failed = JSON.parse(run(s).stdout).decision;
  assert.equal(failed.status, "unmet");
  assert.deepEqual(failed.checks.find((x: { metric: string }) => x.metric === "protected-task-passes").failedTaskIds, ["a"]);
  s.observations.setupCosts.inherited.calls = 13;
  const costly = JSON.parse(run(s).stdout).decision.checks;
  assert.equal(costly.find((x: { metric: string }) => x.metric === "total-cost").status, "unmet");
});

test("a thin protected group and an unknown absolute pass prevent an affirmative assessment", () => {
  const s = study();
  s.policy.protectedStrata = [{ id: "unseen", minTasks: 2 }];
  s.observations.rounds[0].outcomes[0].passed.inherited = null;
  const decision = JSON.parse(run(s).stdout).decision;
  assert.equal(decision.status, "insufficient");
  const coverage = decision.checks.find((x: { metric: string }) => x.metric === "stratum-coverage");
  assert.deepEqual([coverage.lower, coverage.minimum, coverage.status], [0, 2, "insufficient"]);
  const pass = decision.checks.find((x: { metric: string }) => x.metric === "passed-tasks");
  assert.deepEqual([pass.lower, pass.upper], [1, 2]);
});

test("a cost improvement can meet the policy at equal quality, and post-hoc policy swaps fail", () => {
  const s = study();
  for (const round of s.observations.rounds) round.outcomes[0].passed = verdicts(true, true);
  for (const rule of Object.values(s.policy.controls)) {
    rule.minNetGain = 0; rule.minWinningRounds = 0; rule.maxExtraCost.calls = -1;
  }
  s.observations.setupCosts.inherited.calls = 3;
  assert.equal(JSON.parse(run(s).stdout).decision.status, "met");
  assert.equal(run(s, hash("different policy")).status, 2);
  assert.equal(run(s, undefined, false).status, 2);
  s.policy.controls.reset.maxExtraCost.calls = 0;
  assert.equal(run(s).status, 2);
  s.policy.controls.reset.maxExtraCost.calls = -1;
  delete s.policy.controls.reference;
  assert.equal(run(s).status, 2);
});
