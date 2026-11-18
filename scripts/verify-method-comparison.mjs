import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function verifyMethodComparison(directory, call) {
  const sha = bytes => createHash("sha256").update(bytes).digest("hex");
  async function save(name, value) {
    const bytes = JSON.stringify(value) + "\n";
    const path = join(directory, name + ".json");
    await writeFile(path, bytes);
    return [path, sha(bytes)];
  }
  const arms = ["inherited", "reset", "frozen", "reference"].map(role => ({ id: role, role }));
  const costs = count => Object.fromEntries(arms.map(({ id }) => [id, { reviews: count }]));
  const rounds = ["first", "next"].map(id => ({ id, tasks: [{ id: id + "-case", cohortSha256: sha(id + "-input") }] }));
  const protocol = { schemaVersion: 1, arms, costUnits: ["reviews"], rounds };
  const registration = await save("comparison-protocol", protocol);
  const observation = await save("comparison-observations", { schemaVersion: 1, protocolSha256: registration[1], setupCosts: costs(1),
    rounds: [
      { id: "first", costs: costs(2), outcomes: [{ id: "first-case", passed: { inherited: true, reset: false, frozen: true, reference: true } }] },
      { id: "next", costs: costs(null), outcomes: [{ id: "next-case", passed: { inherited: null, reset: true, frozen: false, reference: true } }] },
    ] });
  const result = call(["method-compare", ...registration, ...observation]);
  assert.equal(result.protocolSha256, registration[1]);
  assert.equal(result.observationsSha256, observation[1]);
  assert.deepEqual(result.comparisons.reset.pooled.net, { lower: 0, upper: 1, direction: "undetermined" });
  assert.deepEqual(result.comparisons.reference.witnesses.unresolved, ["next-case"]);
  assert.deepEqual(result.costs.inherited.reviews, { setup: 1, rounds: null, total: null, knownSubtotal: 3, missingEntries: 1 });

  const different = structuredClone(protocol);
  different.rounds[1].tasks[0].cohortSha256 = sha("different-next-input");
  const other = await save("comparison-alternative-protocol", different);
  call(["method-compare", ...other, ...observation], 2);
  call(["method-compare", ...registration, observation[0], registration[1]], 2);
  const controls = Object.fromEntries(arms.slice(1).map(({ id }) => [id, { minNetGain: 1, minWinningRounds: 1, maxExtraCost: { reviews: 0 } }]));
  const policy = await save("comparison-adoption", { schemaVersion: 1, minPassed: 1, minNonemptyRounds: 2,
    protectedTasks: ["first-case"], protectedStrata: [], maxTotalCost: { reviews: 5 }, controls });
  const bound = await save("comparison-policy-protocol", { ...protocol, schemaVersion: 2, policySha256: policy[1] });
  const ledger = await save("comparison-policy-outcomes", { schemaVersion: 1, protocolSha256: bound[1], setupCosts: costs(1),
    rounds: rounds.map(({ id, tasks }) => ({ id, costs: costs(1), outcomes: [{ id: tasks[0].id,
      passed: { inherited: true, reset: false, frozen: false, reference: false } }] })) });
  const evaluate = ["method-compare", ...bound, ...ledger, "--policy", policy[0], "--require-met"];
  assert.equal(call(evaluate).decision.status, "met");
  const limited = await save("comparison-limited", { schemaVersion: 1, protocolSha256: bound[1], setupCosts: costs(10),
    rounds: rounds.map(({ id, tasks }) => ({ id, costs: costs(null), outcomes: [{ id: tasks[0].id,
      passed: { inherited: null, reset: false, frozen: false, reference: false } }] })) });
  assert.equal(call(["method-compare", ...bound, ...limited, "--policy", policy[0], "--require-met"], 1).decision.status, "unmet");
  return { rounds: result.comparisons.reset.byRound.length, unresolved: result.comparisons.reset.pooled.unresolved,
    resetNet: result.comparisons.reset.pooled.net, otherProtocolRejected: true, wrongObservationsDigestRejected: true,
    frozenPolicyChecked: true, budgetExceededExit: 1 };
}
