import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const digest = (input: string | Buffer) => createHash("sha256").update(input).digest("hex");
const packet = (rows: unknown[]) => JSON.stringify({ schemaVersion: 1, method: "text-route-predictions@1",
  fitSha256: "a".repeat(64), inputSha256: "b".repeat(64), rows });
const supply = (id: string, baseline: string, candidate: string) => ({ id, baseline, candidate });

async function files(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "ta-route-score-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return async (predictions: string | Buffer, labels: string | Buffer, expectedStatus = 0, sha = digest(predictions), option?: string) => {
    const before = join(dir, "predictions.json"), after = join(dir, "labels.jsonl");
    await Promise.all([writeFile(before, predictions), writeFile(after, labels)]);
    const result = spawnSync(process.execPath, [cli, "text-route-score", before, sha, after, ...(option ? [option] : [])],
      { encoding: "utf8", timeout: 15000 });
    assert.ifError(result.error);
    assert.equal(result.status, expectedStatus, result.stderr || result.stdout);
    if (expectedStatus !== 0) {
      assert.equal(result.stdout, "");
      return result.stderr;
    }
    return JSON.parse(result.stdout);
  };
}

test("score joins independent labels in frozen prediction order, counts repairs and regressions, and weights queues equally", async (t) => {
  const score = await files(t);
  const predictions = packet([
    supply("c", "sales", "sales"), supply("b", "other", "sales"), supply("d", "returns", "sales"),
    supply("e", "other", "none"), supply("a", "sales", "returns"),
  ]);
  const labels = ["a", "e", "c", "d", "b"].map((id) =>
    JSON.stringify({ id, queue: id === "d" ? "returns" : id === "a" ? null : "sales" })).join("\n") + "\n";
  const report = await score(predictions, labels);
  assert.equal(report.method, "text-route-score@1");
  assert.equal(report.predictionsSha256, digest(predictions));
  assert.equal(report.labelsSha256, digest(labels));
  assert.deepEqual([report.total, report.known, report.unknown, report.fixed, report.regressed], [5, 4, 1, 1, 1]);
  assert.deepEqual(report.baseline, { correct: 2, accuracy: 0.5, macroRecall: (1 + 1 / 3) / 2 });
  assert.deepEqual(report.candidate, { correct: 2, accuracy: 0.5, macroRecall: 1 / 3 });
  assert.deepEqual(report.perQueue, [{ queue: "returns", total: 1, baselineCorrect: 1, candidateCorrect: 0 },
    { queue: "sales", total: 3, baselineCorrect: 1, candidateCorrect: 2 }]);
  assert.deepEqual(report.rows.map((row: { id: string; outcome: string }) => [row.id, row.outcome]),
    [["c", "both-correct"], ["b", "fixed"], ["d", "regressed"], ["e", "both-wrong"], ["a", "unknown"]]);
  assert.deepEqual(report.rows[2], { id: "d", baseline: "returns", candidate: "sales", expected: "returns", outcome: "regressed" });
  const unavailable = await score(packet([supply("x", "__proto__", "constructor")]), '{"id":"x","queue":null}');
  assert.equal(unavailable.known, 0);
  assert.deepEqual(unavailable.candidate, { correct: 0, accuracy: null, macroRecall: null });
  assert.deepEqual(unavailable.perQueue, []);
});

test("review bounds identify exactly which unresolved labels can change the cohort's paired net gain", async t => {
  const score = await files(t);
  const rows = [supply("resolved", "A", "B"), supply("one", "A", "C"), supply("shared", "B", "B"), supply("two", "B", "A")];
  const predictions = packet(rows);
  async function review(queues: (string | null)[]) {
    const labels = rows.map(({ id }, i) => JSON.stringify({ id, queue: queues[i] })).reverse().join("\n");
    return score(predictions, labels, 0, digest(predictions), "--review-bounds");
  }
  const before = await review(["B", null, null, null]);
  const possibilities: number[] = [];
  for (const one of ["A", "B", "C"]) for (const shared of ["A", "B", "C"]) for (const two of ["A", "B", "C"]) {
    const labels = ["B", one, shared, two];
    possibilities.push(rows.reduce((net, row, i) => net + Number(row.candidate === labels[i]) - Number(row.baseline === labels[i]), 0));
  }
  assert.deepEqual(before.reviewBounds, { observedNetCorrect: 1, minNetCorrect: Math.min(...possibilities),
    maxNetCorrect: Math.max(...possibilities), direction: "undetermined", unresolvedDisagreementIds: ["one", "two"] });
  const after = await review(["B", "C", null, "A"]);
  assert.deepEqual(after.reviewBounds, { observedNetCorrect: 3, minNetCorrect: 3, maxNetCorrect: 3,
    direction: "candidate-ahead", unresolvedDisagreementIds: [] });
  assert.equal(after.unknown, 1);
  assert.equal((await review(["A", "A", null, "B"])).reviewBounds.direction, "baseline-ahead");
  assert.equal((await review(["C", "B", null, "C"])).reviewBounds.direction, "tied");
  assert.equal((await review(["B", "C", null, null])).reviewBounds.direction, "candidate-ahead");
  assert.equal((await review(["C", "C", null, null])).reviewBounds.direction, "undetermined");
});

test("score rejects digest drift, malformed versions, ambiguous records and incomplete or extended label sets", async (t) => {
  const score = await files(t);
  const one = supply("a", "A", "B");
  const predictions = packet([one]);
  const labels = '{"id":"a","queue":"B"}';
  await score(predictions + "\n", labels, 2, digest(predictions));
  for (const input of [
    predictions.replace('"schemaVersion":1', '"schemaVersion":2'),
    predictions.replace('"id":"a"', '"id":"x","\\u0069d":"a"'),
    predictions.replace('"rows":', '"extra":0,"rows":'),
    predictions.replace("a".repeat(64), "not-a-digest"), packet([]), packet([one, one]),
    packet([supply("😀".repeat(65), "A", "B")]), packet([supply("a", " ", "B")]),
    Buffer.concat([Buffer.from(predictions), Buffer.of(0xff)]),
  ]) await score(input, labels, 2);
  for (const input of [labels.replace('"a"', '"b"'), labels + "\n" + labels, labels + '\n{"id":"b","queue":null}',
    '{"id":"a","queue":null,"queue":"A"}', '{"id":"a","queue":5}', "", Buffer.of(0xff)]) {
    await score(predictions, input, 2);
  }
});
