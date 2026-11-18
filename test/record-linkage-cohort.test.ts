import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { initializeImprovement, nextImprovement, observeImprovement, promoteImprovement, readImprovementLedger, runImprovement, trialImprovement, validateLedger } from "../src/improvement.ts";
import { promoteImprovementGroup, requalifyImprovementGroup } from "../src/improvement-governance.ts";
import { improvementCohorts } from "../src/improvement-identity.ts";
import { validateLearningPacket } from "../src/improvement-learning.ts";
import { improvementRolloutStatus, shadowImprovement, stageImprovement } from "../src/improvement-rollout.ts";

const seed = { schemaVersion: 1, detailId: "identity", keys: [
  { record: "id", detail: "identity" }, { record: "code", detail: "accession" },
], enabledKeys: [], fields: [{ record: "medium", detail: "material" }] };
const candidate = { ...seed, enabledKeys: ["id"] };
const verdict = (accepted: boolean) => ({ accepted, protectedPass: true });
const row = (id: number, decoy: number) => ({
  record: { id, medium: null },
  details: [id, decoy].map(i => ({ identity: i, accession: "K-" + i, material: "wood" })),
});
function answer(id: number) {
  return { decision: "enrich", matched: id, record: { id, medium: "wood" }, provenance: { medium: { detailId: id, field: "material" } } };
}

test("linkage qualification uses declared cross-field identities even for inactive and missing keys", () => {
  const source = improvementCohorts("record-linkage", [seed]);
  const original = { input: row(1, 7) };
  const changed = { input: { record: { tracking: "new" }, details: [{ identity: 7, material: "stone" }] } };
  assert.ok(source.overlap(original, changed));
  assert.ok(source.overlap(original, { input: { record: { code: "K-7" }, details: [] } }));
  assert.ok(source.overlap(original, { input: { record: { id: 1 }, details: [] } }));
  assert.ok(!source.overlap(original, { input: { record: { id: "1" }, details: [] } }));
  assert.ok(!source.overlap(original, { input: row(2, 9) }));
  assert.ok(!source.identified({ input: { record: { tracking: 1 }, details: [] } }));
  assert.ok(!source.identified({ input: null }));
});

test("both learning packet versions reject reused detail material across differently shaped cases", () => {
  const sample = (id: string, input: unknown) => ({ id, input, expected: {} });
  const round = (n: number) => ({ id: "r" + n, family: "link", phase: n ? "holdout" : "development",
    kind: "record-linkage", developmentCases: [sample("dev-" + n, row(n + 1, n + 11))],
    cases: [sample("case-" + n, row(n + 21, n + 31))], candidates: { frozen: seed, learned: candidate } });
  const rounds = [round(0), round(1), round(2)];
  for (const schemaVersion of [1, 2]) {
    const packet = { schemaVersion, evidence: "offline", model: "test", actions: ["frozen", "learned"],
      attemptBudget: 1, deadlineMs: 1000, rounds };
    assert.doesNotThrow(() => validateLearningPacket(packet));
    const alias = structuredClone(packet);
    alias.rounds[2].cases[0].input = { record: { code: "K-1", note: "cross field" }, details: [] };
    assert.throws(() => validateLearningPacket(alias), /cohort.*case-2/i);
  }
});

test("production needs distinct supported record sources after protecting development and the suite", async t => {
  const work = await mkdtemp(join(tmpdir(), "ta-linkage-qualification-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", work]);
  const id = "intake";
  const guard = row(100, 101);
  const development = row(10, 11);
  Object.assign(guard.details[0], { alternate: "shared" });
  Object.assign(development.details[1], { alternate: "shared" });
  const start = await initializeImprovement(work, id, { domain: "record-linkage", profile: "production",
    artifact: seed, gate: { minAgeMs: 0, minPairs: 2 }, cases: [
      { id: "guard", input: { ...guard, record: { id: 100, medium: "clay" } },
        expected: { decision: "unchanged", matched: null, record: { id: 100, medium: "clay" }, provenance: {} }, protected: true },
      { id: "repair", input: row(102, 103), expected: answer(102) },
    ] });
  for (const entry of [row(104, 101), development]) {
    const observed = await runImprovement(work, id, entry);
    await observeImprovement(work, id, observed.id, { source: "review", baseline: verdict(false), expected: answer(entry.record.id) });
  }
  const dev = (await nextImprovement(work, id)).development;
  assert.equal(dev.length, 1);
  const expanded = { ...candidate, keys: [...candidate.keys, { record: "alternateKey", detail: "alternate" }] };
  await assert.rejects(trialImprovement(work, id, { parent: start.release.id, artifact: expanded,
    developmentRuns: dev.map(item => item.runId) }), /independent sources under both trial policies/);
  const trial = await trialImprovement(work, id, { parent: start.release.id, artifact: candidate,
    developmentRuns: dev.map(item => item.runId) });
  assert.equal(trial.status, "ready");
  const { state } = await readImprovementLedger(work, id);
  state.trials[0].developmentRuns = ["missing-source"];
  assert.throws(() => validateLedger(state, id), /trial development runs/);
  const rollout = await stageImprovement(work, id, trial.id,
    { schemaVersion: 1, minRuns: 3, maxFailedRuns: 0, maxElapsedP95Ms: 30_000, maxAgeMs: 180_000 });
  async function shadow(label: string, input: unknown) {
    const path = join(work, label + ".json");
    await writeFile(path, JSON.stringify(input));
    const { run } = await shadowImprovement(work, id, rollout.rolloutId, label, path);
    await observeImprovement(work, id, run.id, { source: "audit", baseline: verdict(false), candidate: verdict(true) });
  }
  await shadow("fresh", row(20, 21));
  await shadow("reorder", { record: { ...row(20, 21).record, rowToken: "relocated" }, details: row(20, 21).details.reverse() });
  assert.equal((await improvementRolloutStatus(work, id)).attempts.distinctSucceeded, 1);
  await shadow("development-decoy", row(30, 11));
  await shadow("suite-decoy", row(31, 101));
  assert.equal((await improvementRolloutStatus(work, id)).attempts.distinctSucceeded, 1);
  await assert.rejects(promoteImprovement(work, id, trial.id), /independent/);
  await shadow("independent", row(42, 43));
  await assert.rejects(promoteImprovement(work, id, trial.id), /insufficient-shadow-runs/);
  await shadow("extra", row(44, 45));
  assert.equal((await promoteImprovement(work, id, trial.id)).release.trialId, trial.id);
});

test("group qualification remembers downstream source material across different requests and rounds", async t => {
  const work = await mkdtemp(join(tmpdir(), "ta-linkage-pipeline-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", work]);
  const upstream = (level: number) => ({ entrypoint: "run",
    source: "export const run = input => input.data ?? (input.flag <= " + level + " ? input.flag : 0);" });
  const byCode = (id: number) => ({ record: { code: "K-" + id, medium: null }, details: row(id, id + 1).details });
  const codeAnswer = (id: number) => ({ ...answer(id), record: { code: "K-" + id, medium: "wood" } });
  const up = await initializeImprovement(work, "up", { domain: "coding", artifact: upstream(0), cases: [
    { id: "f1", input: { flag: 1 }, expected: 1 }, { id: "f2", input: { flag: 2 }, expected: 2 }] });
  const down = await initializeImprovement(work, "down", { domain: "record-linkage", artifact: seed, cases: [
    { id: "s1", input: row(80, 81), expected: answer(80) },
    { id: "s2", input: byCode(90), expected: codeAnswer(90) }] });
  const round = async (u: string, d: string, n: number, keys: string[]) => {
    const a = await trialImprovement(work, "up", { parent: u, artifact: upstream(n), developmentRuns: [] });
    const b = await trialImprovement(work, "down", { parent: d, artifact: { ...seed, enabledKeys: keys }, developmentRuns: [] });
    return [{ objectId: "up", trialId: a.id }, { objectId: "down", trialId: b.id }];
  };
  const members = await round(up.release.id, down.release.id, 1, ["id"]);
  const first = { id: "first", input: { request: "a", data: row(20, 21) }, expected: answer(20) };
  const alias = { id: "alias", input: { request: "b", data: row(70, 21) }, expected: answer(70) };
  assert.equal((await promoteImprovementGroup(work, { group: "pipeline", members, cases: [first, alias] })).status, "invalid");
  const approved = await promoteImprovementGroup(work, { group: "pipeline", members, cases: [first] });
  assert.equal(approved.status, "ready");
  if (approved.status !== "ready") return;
  await requalifyImprovementGroup(work, "pipeline", approved.id);
  const next = await round(approved.members[0].release, approved.members[1].release, 2, ["id", "code"]);
  const blocked = await promoteImprovementGroup(work, { group: "pipeline", members: next, cases: [alias] });
  assert.equal(blocked.status, "invalid");
  if (blocked.status === "invalid") assert.match(blocked.details, /independent at every stage/);
  const fresh = { id: "fresh", input: { request: "c", data: byCode(40) }, expected: codeAnswer(40) };
  assert.equal((await promoteImprovementGroup(work, { group: "pipeline", members: next, cases: [fresh] })).status, "ready");
});
