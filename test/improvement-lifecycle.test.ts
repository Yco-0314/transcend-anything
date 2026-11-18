import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const node = process.execPath;

async function sandbox(t) {
  const scratch = await mkdtemp(join(tmpdir(), "ta-improvement-lifecycle-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const workspace = join(scratch, "source");
  const restored = join(scratch, "restored");
  for (const path of [workspace, restored]) {
    await mkdir(path);
    execFileSync("git", ["init", "--quiet", path]);
  }
  const snapshot = async (name: string, value: unknown) => {
    const path = join(scratch, name);
    await writeFile(path, JSON.stringify(value));
    return path;
  };
  const call = (directory: string, args: string[], expected = 0) => {
    const result = spawnSync(node, [cli, "--workspace", directory, ...args], { encoding: "utf8", timeout: 30_000 });
    assert.equal(result.status, expected, result.stderr || result.error?.message || result.stdout);
    return expected === 2 ? result.stderr : JSON.parse(result.stdout);
  };
  return { scratch, workspace, restored, snapshot, call };
}

const priority = { when: { priority: "urgent" }, then: { queue: "urgent" } };
const ask = { when: { topic: "order" }, then: { followUp: "What is your order ID?" } };
const useOrder = { when: { topic: "order", hasOrderId: true }, then: { queue: "orders" } };
const rules = (...extra) => ({ defaultQueue: "general", rules: [priority, ...extra] });
const verdict = (accepted: boolean) => ({ accepted, protectedPass: true });

test("a cold workflow picks successive candidates using observed corrections and restores the complete ledger", async (t) => {
  const { scratch, workspace, restored, snapshot, call } = await sandbox(t);
  const owned = (args: string[], expected = 0) => call(workspace, args, expected);
  const cases = [
    { id: "anchor", input: { priority: "urgent", topic: "order", orderId: "urgent-0" }, expected: { queue: "urgent" }, protected: true },
    { id: "holdout-follow-up", input: { topic: "order", requestedQueue: "sales" }, expected: ask.then },
    { id: "holdout-context", input: { topic: "order", orderId: "held-1", requestedQueue: "sales" }, expected: useOrder.then },
  ];
  const spec = await snapshot("spec.json", { domain: "workflow", artifact: rules(), cases, gate: { minPairs: 1, minAgeMs: 0 } });
  const initial = owned(["improvement-init", "helpdesk", spec]).release;
  const unknown = await snapshot("unknown.json", { topic: "order" });
  const known = await snapshot("known.json", { topic: "order", orderId: "fresh-1" });
  const shadowUnknown = await snapshot("shadow-unknown.json", { topic: "order", requestedQueue: "returns" });
  const shadowKnown = await snapshot("shadow-known.json", { topic: "order", orderId: "separate-shadow-2", requestedQueue: "returns" });
  const initialRun = owned(["improvement-run", "helpdesk", unknown]);
  assert.deepEqual(initialRun.baseline.output, { queue: "general" });

  const firstObservation = await snapshot("first-observation.json", {
    source: "offline-reviewer", baseline: verdict(false), expected: ask.then,
  });
  owned(["improvement-feedback", "helpdesk", initialRun.id, firstObservation]);
  const context0 = owned(["improvement-next", "helpdesk"]);
  assert.deepEqual(context0.development.map(({ runId }) => runId), [initialRun.id]);
  assert.equal(JSON.stringify(context0).includes("holdout"), false);

  const pick1 = await snapshot("pool-1.json", {
    parent: initial.id, budget: 2,
    candidates: [{ defaultQueue: "bad", rules: [] }, rules(ask), rules(useOrder, ask)],
  });
  const t1 = owned(["improvement-propose", "helpdesk", pick1]);
  assert.equal(t1.status, "ready");
  assert.deepEqual(t1.decision.gained, ["holdout-follow-up"]);
  assert.deepEqual(t1.search.attempts.map(({ casesPassed }) => casesPassed), [0, 1]);
  assert.match(owned(["improvement-promote", "helpdesk", t1.id], 2), /mature matched feedback/i);
  const feedback = await snapshot("shadow.json", { source: "paired-reviewer", baseline: verdict(false), candidate: verdict(true) });
  const reused = owned(["improvement-run", "helpdesk", unknown, t1.id]);
  owned(["improvement-feedback", "helpdesk", reused.id, feedback]);
  assert.match(owned(["improvement-promote", "helpdesk", t1.id], 2), /mature matched feedback/i);
  const shadow1 = owned(["improvement-run", "helpdesk", shadowUnknown, t1.id]);
  assert.deepEqual(shadow1.candidate.output, ask.then);
  owned(["improvement-feedback", "helpdesk", shadow1.id, feedback]);
  const s1 = owned(["improvement-promote", "helpdesk", t1.id]).release;
  assert.equal(s1.parent, initial.id);
  assert.deepEqual(owned(["improvement-run", "helpdesk", unknown]).baseline.output, ask.then);

  const r1 = owned(["improvement-run", "helpdesk", known]);
  assert.deepEqual(r1.baseline.output, ask.then);
  const secondObservation = await snapshot("second-observation.json", {
    source: "offline-reviewer", baseline: verdict(false), expected: useOrder.then,
  });
  owned(["improvement-feedback", "helpdesk", r1.id, secondObservation]);
  assert.match(owned(["improvement-feedback", "helpdesk", r1.id, secondObservation], 2), /already recorded/i);
  const pick2 = await snapshot("pool-2.json", { parent: s1.id, budget: 2,
    candidates: [rules({ when: { priority: "medium" }, then: { queue: "billing" } }, ask), rules(useOrder, ask)] });
  const t2 = owned(["improvement-propose", "helpdesk", pick2]);
  assert.deepEqual(t2.developmentRuns, [r1.id]);
  assert.deepEqual(t2.decision.gained, ["holdout-context"]);
  const shadow2 = owned(["improvement-run", "helpdesk", shadowKnown, t2.id]);
  owned(["improvement-feedback", "helpdesk", shadow2.id, feedback]);
  const s2 = owned(["improvement-promote", "helpdesk", t2.id]).release;
  assert.equal(s2.parent, s1.id);

  const correctedRubric = await snapshot("corrected.json", cases.map((entry) => entry.id === "holdout-context"
    ? { ...entry, expected: ask.then } : entry));
  const rescore = owned(["improvement-rescore", "helpdesk", t2.id, correctedRubric]);
  assert.deepEqual(rescore.decision.lost, ["holdout-context"]);
  assert.equal(owned(["improvement-status", "helpdesk"]).release.id, s2.id);

  const observe = () => owned(["improvement-run", "helpdesk", known]).baseline.output;
  assert.deepEqual(observe(), useOrder.then);
  assert.equal(owned(["improvement-rollback", "helpdesk"]).release.id, s1.id);
  assert.deepEqual(observe(), ask.then);
  assert.equal(owned(["improvement-restore", "helpdesk", s2.id]).release.id, s2.id);
  assert.deepEqual(observe(), useOrder.then);
  assert.match(owned(["improvement-promote", "helpdesk", t1.id], 2), /stale/i);

  const path = join(scratch, "helpdesk.bundle");
  const exported = owned(["improvement-export", "helpdesk", path]);
  assert.match(call(restored, ["improvement-import", "helpdesk", path, "0".repeat(64)], 2), /SHA-256/i);
  assert.equal(call(restored, ["improvement-import", "helpdesk", path, exported.sha256]).release.id, s2.id);
  const replay = call(restored, ["improvement-replay", "helpdesk", shadow2.id]);
  assert.equal(replay.reproduced, true);
  assert.deepEqual(replay.receipt.candidate.output, useOrder.then);
  assert.equal(call(restored, ["improvement-status", "helpdesk"]).rescores, 1);
});

test("improvement rejects invalid identifiers, incomplete specifications, and premature feedback", async (t) => {
  const { workspace, restored, snapshot, call } = await sandbox(t);
  const packet = await snapshot("invalid.json", { domain: "workflow" });
  assert.match(call(workspace, ["improvement-init", "helpdesk", packet], 2), /invalid improvement specification/i);
  assert.equal(await readFile(packet, "utf8"), '{"domain":"workflow"}');
  assert.match(call(restored, ["improvement-status", "helpdesk"], 2), /not initialized/i);
  assert.match(call(workspace, ["improvement-status", "../../main"], 2), /invalid improvement object ID/i);
  const spec = await snapshot("spec.json", { domain: "workflow", artifact: rules(), gate: { minPairs: 1, minAgeMs: 86_400_000 },
    cases: [{ id: "anchor", input: { priority: "urgent" }, expected: { queue: "urgent" }, protected: true }] });
  call(workspace, ["improvement-init", "helpdesk", spec]);
  const input = await snapshot("input.json", { topic: "order" });
  const run = call(workspace, ["improvement-run", "helpdesk", input]);
  const feedback = await snapshot("feedback.json", { source: "reviewer", baseline: verdict(true) });
  assert.match(call(workspace, ["improvement-feedback", "helpdesk", run.id, feedback], 2), /not mature/i);
});
