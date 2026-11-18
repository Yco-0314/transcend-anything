import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { initializeImprovement, observeImprovement, runImprovement } from "../src/improvement.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const sha = (bytes: string) => createHash("sha256").update(bytes).digest("hex");

test("review binds every selected row to its reference, replays the old router and measures incompatible labels", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ta-reviewed-pool-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  execFileSync("git", ["init", "-q", root]);
  const obj = "support";
  await initializeImprovement(root, obj, { domain: "workflow", artifact: { defaultQueue: "manual", rules: [] },
    cases: [{ id: "protected", input: { topic: "billing" }, expected: { queue: "manual" }, protected: true }] });
  const need = await runImprovement(root, obj, { topic: "repair", priority: "high" });
  await observeImprovement(root, obj, need.id, { source: "history", expected: { queue: "fix" },
    baseline: { accepted: false, protectedPass: true } });
  const contents = ["door", "window", "lock", "latch"].map((text) => JSON.stringify({ topic: "repair", text })).join("\n");
  await writeFile(join(root, "desk.jsonl"), contents);
  const manifest = join(root, "sources.json");
  await writeFile(manifest, JSON.stringify({ schemaVersion: 1, budget: 8, sources: [{ id: "desk", path: "desk.jsonl", sha256: sha(contents) }] }));
  const invoke = (args: string[], code = 0) => {
    const p = spawnSync(process.execPath, [cli, "--workspace", root, ...args], { encoding: "utf8", timeout: 15000 });
    assert.ifError(p.error);
    assert.equal(p.status, code, p.stderr || p.stdout);
    if (code === 2) { assert.equal(p.stdout, ""); return p.stderr; }
    return JSON.parse(p.stdout);
  };
  const collection = invoke(["improvement-collect", obj, manifest]);
  const [a,b,c,d] = collection.report.rows.map(({ id }) => id);
  const packet = { schemaVersion: 1, reviewer: "external-review", collectionReportSha256: collection.reportSha256,
    rows: [{ id: a, reference: "case-1", outcome: "route", queue: "fix" }, { id: b, reference: "case-2", outcome: "route", queue: "manual" },
      { id: c, reference: "case-3", outcome: "unknown" }, { id: d, reference: "case-4", outcome: "abstain" }] };
  const review = join(root, "reviews.json");
  const save = async (input: unknown) => {
    const bytes = JSON.stringify(input);
    await writeFile(review, bytes);
    return sha(bytes);
  };
  const args = (digest: string) => ["improvement-collect-review", collection.runDirectory, root, review, digest];
  const pinned = await save(packet);
  const result = invoke(args(pinned));
  assert.deepEqual(result.counts, { selected: 4, resolved: 2, unknown: 1, abstained: 1, baselineErrors: 1,
    suggestionCorrect: 1, suggestionWrong: 1, suggestionAbsent: 0, suggestionUnverifiable: 2, unresolvedWithoutSuggestion: 0,
    projectionConflicts: 1, minimumProjectionErrors: 1 });
  assert.deepEqual(result.conflicts[0].queueCounts, [{ queue: "fix", count: 1 }, { queue: "manual", count: 1 }]);
  assert.deepEqual(result.rows.map(({ id, reference }) => [id, reference]), packet.rows.map(({ id, reference }) => [id, reference]));
  assert.deepEqual(result.projectionAudit.topic, {
    groups: 1, singletonGroups: 0, minimumErrors: 1, conflictingPairs: [[
      { id: a, queue: "fix", reference: "case-1", source: collection.report.rows[0].source },
      { id: b, queue: "manual", reference: "case-2", source: collection.report.rows[1].source },
    ]],
  });
  const separate = { groups: 2, singletonGroups: 2, minimumErrors: 0, conflictingPairs: [] };
  assert.deepEqual(result.projectionAudit.cleanedText, separate);
  assert.deepEqual(result.projectionAudit.topicAndCleanedText, separate);
  assert.equal(result.reviewSha256, pinned);
  assert.match(result.execution.evaluator, /^[a-f0-9]{64}$/);
  assert.equal(result.budget, 8);
  await runImprovement(root, obj, { topic: "other" });
  const ref = () => execFileSync("git", ["-C", root, "for-each-ref", "refs/ta/"], { encoding: "utf8" });
  const prior = ref();
  const archives = await readdir(join(root, "runs"));
  assert.deepEqual(invoke(args(pinned)), result);
  for (const rows of [packet.rows.slice(1), [...packet.rows.slice(1), packet.rows[1]],
    packet.rows.map((row,i) => i === 2 ? { ...row, queue: "surprise" } : row),
    packet.rows.map((row,i) => i === 0 ? { ...row, id: "0".repeat(64) } : row)]) {
    invoke(args(await save({ ...packet, rows })), 2);
  }
  await save(packet);
  invoke(args("0".repeat(64)), 2);
  const undecided = { ...packet, rows: packet.rows.map(({ id, reference }) => ({ id, reference, outcome: "unknown" })) };
  const emptyAudit = invoke(args(await save(undecided))).projectionAudit;
  for (const projection of Object.values(emptyAudit)) {
    assert.deepEqual(projection, { groups: 0, singletonGroups: 0, minimumErrors: 0, conflictingPairs: [] });
  }
  const repeated = JSON.stringify(packet).replace('"outcome":"route"', '"outcome":"unknown","outcome":"route"');
  await writeFile(review, repeated);
  assert.match(invoke(args(sha(repeated)), 2), /duplicate/i);
  await save(packet);
  await writeFile(join(root, "desk.jsonl"), contents + "\n");
  invoke(args(pinned), 2);
  assert.equal(ref(), prior);
  assert.deepEqual(await readdir(join(root, "runs")), archives);
});

test("review distinguishes repeated titles across topics and cites the verified source bytes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ta-repeated-text-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  execFileSync("git", ["init", "-q", root]);
  await initializeImprovement(root, "triage", { domain: "workflow", artifact: { defaultQueue: "manual", rules: [] },
    cases: [{ id: "protected", input: { topic: "billing" }, expected: { queue: "manual" }, protected: true }] });
  const source = [
    ["a", " cafe\u0301   case "], ["a", "café case"], ["b", "café case"],
    ["c", "café case"], ["d", "café case"], ["a", "other"],
  ].map(([topic, text]) => JSON.stringify({ topic, text })).join("\r\n");
  await writeFile(join(root, "tickets.jsonl"), source);
  const manifest = join(root, "sources.json");
  await writeFile(manifest, JSON.stringify({ schemaVersion: 2, budget: 8, exploreBudget: 8,
    sources: [{ id: "desk", path: "tickets.jsonl", sha256: sha(source) }] }));
  const call = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [cli, "--workspace", root, ...args], { encoding: "utf8" }));
  const selection = call("improvement-collect", "triage", manifest);
  assert.equal(selection.report.rows.length, 5);
  const labels = new Map([["a", "a"], ["b", "b"], ["c", "b"], ["d", "c"]]);
  const reviews = selection.report.rows.map(({ id, topic, text }) => ({
    id, reference: "ticket-" + id, outcome: "route", queue: text === "other" ? "b" : labels.get(topic),
  }));
  const bytes = JSON.stringify({ schemaVersion: 1, reviewer: "external", collectionReportSha256: selection.reportSha256, rows: reviews.reverse() });
  const path = join(root, "reviews.json");
  await writeFile(path, bytes);
  const { counts, projectionAudit } = call("improvement-collect-review", selection.runDirectory, root, path, sha(bytes));
  const { topic, cleanedText, topicAndCleanedText } = projectionAudit;
  assert.deepEqual([topic.groups, topic.singletonGroups, topic.minimumErrors], [4, 3, 1]);
  assert.deepEqual([cleanedText.groups, cleanedText.singletonGroups, cleanedText.minimumErrors], [2, 1, 2]);
  assert.deepEqual(topicAndCleanedText, { groups: 5, singletonGroups: 5, minimumErrors: 0, conflictingPairs: [] });
  assert.equal(counts.minimumProjectionErrors, 1);
  assert.equal(cleanedText.conflictingPairs.length, 1);
  assert.deepEqual(cleanedText.conflictingPairs[0].map(({ queue }) => queue), ["a", "b"]);
  for (const witness of cleanedText.conflictingPairs[0]) {
    const { id, line, byteOffset, sizeBytes } = witness.source;
    assert.equal(id, "desk");
    const raw = Buffer.from(source).subarray(byteOffset, byteOffset + sizeBytes).toString("utf8");
    assert.equal(raw, source.split("\n")[line - 1]);
    const saved = JSON.parse(raw);
    assert.equal(witness.id, sha(JSON.stringify([saved.topic, "café case"])));
    assert.equal(witness.reference, "ticket-" + witness.id);
    if (saved.topic === "a") assert.equal(line, 1);
  }
});
