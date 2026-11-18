import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import * as routing from "../src/text-route.ts";

const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "ta-late-labels-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let n = 0;
  const file = async (rows: object[]) => {
    const path = join(root, String(++n)), raw = rows.map(row => JSON.stringify(row) + "\n").join("");
    await writeFile(path, raw);
    return { path, digest: sha(raw) };
  };
  const predict = async (parent, rows) => routing.predictTextRoutes(root, parent.runDirectory, parent.fitSha256, (await file(rows)).path);
  const update = async (parent, packet, rows, retain: boolean | "requested" = false) => {
    const labels = await file(rows);
    return routing.updateTextRoutes(root, parent.runDirectory, parent.fitSha256, packet.runDirectory, packet.predictionsSha256,
      labels.path, labels.digest, retain);
  };
  const late = async (parent, packet, rows) => {
    const labels = await file(rows);
    return routing.applyLateTextRouteReviews(root, parent.runDirectory, parent.fitSha256, packet.runDirectory, packet.predictionsSha256,
      labels.path, labels.digest);
  };
  const initial = await routing.fitTextRoutes(root, (await file([{ id: "seed", text: "box supplies", queue: "post" }])).path,
    { minObservations: 1, minAgreement: { numerator: 1, denominator: 1 } });
  return { root, file, initial, predict, update, late };
}
const ticket = (id: string) => ({ id, text: "repair order " + id, topic: "intake", context: "day" });

test("keeping outstanding reviews can open and inherit a batch with no labels at all", async t => {
  const { initial, predict, update } = await workspace(t);
  const first = await predict(initial, [ticket("one"), ticket("two")]);
  await assert.rejects(update(initial, first, []));
  const waiting = await update(initial, first, [], true);
  assert.equal(waiting.report.resolved, 1);
  assert.equal(waiting.report.rows, 1);
  assert.equal(waiting.report.pending, 2);
  const raw = await readFile(join(waiting.runDirectory, "pending.sha256"));
  assert.equal(sha(raw), waiting.report.pendingSha256);
  assert.doesNotMatch(raw.toString(), /repair|intake|day/);
  const second = await predict(waiting, [ticket("three")]);
  const stillWaiting = await update(waiting, second, []);
  assert.equal(stillWaiting.report.pending, 3);
  assert.equal(stillWaiting.report.resolved, 1);
  await assert.rejects(predict(stillWaiting, [{ ...ticket("one"), text: "different wording" }]), /previously seen/i);
  await assert.rejects(predict(stillWaiting, [{ ...ticket("three"), id: "fresh" }]), /repeated title/i);
});

test("late reviews replace explicit nulls, append omitted tickets once and keep other batches outstanding", async t => {
  const { initial, predict, update, late } = await workspace(t);
  const first = await predict(initial, [ticket("one"), ticket("two"), ticket("three")]);
  const waiting = await update(initial, first, [{ id: "one", queue: null }, { id: "three", queue: "post" }], true);
  const second = await predict(waiting, [ticket("four")]);
  const both = await update(waiting, second, []);
  assert.deepEqual([both.report.rows, both.report.unresolved, both.report.pending], [3, 1, 3]);
  const labels = [{ id: "two", queue: "repair" }, { id: "one", queue: "repair" }];
  const mature = await late(both, first, labels);
  const readArchive = (file: string) => readFile(join(mature.runDirectory, file), "utf8");
  const training = (await readArchive("training.jsonl")).trimEnd().split("\n").map(row => JSON.parse(row));
  assert.deepEqual(training.slice(1), [
    { ...ticket("one"), queue: "repair" }, { ...ticket("three"), queue: "post" }, { ...ticket("two"), queue: "repair" },
  ]);
  const audit = await readArchive("update.json");
  assert.equal(sha(audit), mature.updateSha256);
  assert.equal(sha(await readArchive("labels.jsonl")), JSON.parse(audit).labelsSha256);
  assert.deepEqual(JSON.parse(audit), { schemaVersion: 1, method: "text-route-late-review@1", parentFitSha256: both.fitSha256,
    predictionsSha256: first.predictionsSha256, labelsSha256: sha(await readArchive("labels.jsonl")), childFitSha256: mature.fitSha256, resolved: 2 });
  assert.deepEqual([mature.report.rows, mature.report.resolved, mature.report.pending], [4, 4, 1]);
  assert.equal((await late(both, first, labels)).fitSha256, mature.fitSha256);
  await assert.rejects(late(mature, first, labels), /pending|outstanding/i);
  await assert.rejects(predict(mature, [{ ...ticket("one"), id: "other" }]), /repeated title/i);
  const later = await late(mature, second, [{ id: "four", queue: "repair" }]);
  assert.deepEqual([later.report.rows, later.report.resolved, later.report.pending], [5, 5, 0]);
  assert.equal(later.report.pendingSha256, sha(""));
  const next = await predict(later, [ticket("five")]);
  assert.equal((await update(later, next, [])).report.pending, 1);
});

test("late review admission is atomic and scoped to the frozen packet and branch", async t => {
  const { root, file, initial, predict, update, late } = await workspace(t);
  const tickets = [ticket("one"), ticket("two"), ticket("done")];
  const first = await predict(initial, tickets);
  const foreign = await predict(initial, [ticket("one"), ticket("other")]);
  const waiting = await update(initial, first, [{ id: "done", queue: "post" }], true);
  const otherBranch = await update(initial, foreign, [], true);
  const legacy = await update(initial, first, [{ id: "done", queue: "post" }]);
  const incoming = [{ id: "one", queue: "repair" }];
  const before = (await readdir(join(root, "runs"))).sort();
  await assert.rejects(late(legacy, first, incoming), /retain pending/i);
  await assert.rejects(late(waiting, foreign, incoming), /outstanding/i);
  await assert.rejects(late(otherBranch, first, incoming), /outstanding/i);
  for (const invalid of [[], [{ id: "one", queue: null }], [incoming[0], { id: "done", queue: "post" }],
      [incoming[0], { id: "foreign", queue: "repair" }], [incoming[0], incoming[0]]]) {
    await assert.rejects(late(waiting, first, invalid));
  }
  const labels = await file(incoming);
  const apply = (fitSha: string, predSha: string, labelSha: string) => routing.applyLateTextRouteReviews(root,
    waiting.runDirectory, fitSha, first.runDirectory, predSha, labels.path, labelSha);
  await assert.rejects(apply("0".repeat(64), first.predictionsSha256, labels.digest), /digest/i);
  await assert.rejects(apply(waiting.fitSha256, "0".repeat(64), labels.digest), /digest/i);
  await assert.rejects(apply(waiting.fitSha256, first.predictionsSha256, "0".repeat(64)), /digest/i);
  const packetPath = join(first.runDirectory, "predictions.json"), packet = await readFile(packetPath);
  await writeFile(packetPath, Buffer.concat([packet, Buffer.from(" ")]));
  await assert.rejects(late(waiting, first, incoming), /digest/i);
  await writeFile(packetPath, packet);
  const ticketsPath = join(first.runDirectory, "tickets.jsonl"), original = await readFile(ticketsPath);
  for (const field of ["id", "text", "topic", "context"]) {
    const altered = [{ ...tickets[0], [field]: "changed" }, ...tickets.slice(1)];
    await writeFile(ticketsPath, altered.map(row => JSON.stringify(row) + "\n").join(""));
    await assert.rejects(late(waiting, first, incoming), /frozen tickets/i);
  }
  await writeFile(ticketsPath, original);
  const pendingPath = join(waiting.runDirectory, "pending.sha256"), pending = await readFile(pendingPath);
  await writeFile(pendingPath, Buffer.alloc(0));
  await assert.rejects(late(waiting, first, incoming), /pending reviews differ/i);
  await writeFile(pendingPath, pending);
  assert.deepEqual((await readdir(join(root, "runs"))).sort(), before);
  assert.equal((await late(waiting, first, incoming)).report.pending, 1);
});

test("retaining an omitted ticket reserves training capacity to complete its review", async t => {
  const { initial, predict, update } = await workspace(t);
  const tickets = Array.from({ length: 8192 }, (_, i) => ({ id: String(i), text: "case " + i }));
  const packet = await predict(initial, tickets);
  await assert.rejects(update(initial, packet, [], true), /cumulative|capacity/i);
});

test("a newly arrived label changes the next prediction while the historical packet stays frozen", async t => {
  const { initial, predict, update, late } = await workspace(t);
  const first = await predict(initial, [ticket("one")]);
  const waiting = await update(initial, first, [], true);
  const newTicket = { id: "future", context: "day", text: "box supplies replenishment" };
  const forecast = async model => {
    const result = await predict(model, [newTicket]);
    return JSON.parse(await readFile(join(result.runDirectory, "predictions.json"), "utf8")).rows[0];
  };
  assert.deepEqual(await forecast(waiting), { id: "future", baseline: "post", candidate: "post" });
  const [updated, retried] = await Promise.all([1, 2].map(() => late(waiting, first, [{ id: "one", queue: "repair" }])));
  assert.equal(updated.fitSha256, retried.fitSha256);
  assert.equal(updated.updateSha256, retried.updateSha256);
  assert.deepEqual(await forecast(updated), { id: "future", baseline: "post", candidate: "repair" });
  assert.equal(sha(await readFile(join(first.runDirectory, "predictions.json"))), first.predictionsSha256);
});

test("requested-only retention preserves omitted history without accepting unsolicited late labels", async t => {
  const { initial, predict, update, late } = await workspace(t);
  const first = await predict(initial, [ticket("requested"), ticket("omitted"), ticket("known")]);
  const requested = await update(initial, first, [{ id: "requested", queue: null }, { id: "known", queue: "post" }], "requested");
  assert.deepEqual([requested.report.rows, requested.report.pending, requested.report.pendingScope], [3, 1, "requested"]);
  await assert.rejects(late(requested, first, [{ id: "omitted", queue: "repair" }]), /outstanding/i);
  await assert.rejects(late(requested, first, [{ id: "known", queue: "repair" }]), /outstanding/i);
  await assert.rejects(predict(requested, [{ ...ticket("omitted"), text: "different" }]), /previously seen/i);
  const second = await predict(requested, [ticket("second")]);
  const inherited = await update(requested, second, []);
  assert.deepEqual([inherited.report.pending, inherited.report.pendingScope], [1, "requested"]);
  await assert.rejects(late(inherited, second, [{ id: "second", queue: "repair" }]), /outstanding/i);
  const mature = await late(inherited, first, [{ id: "requested", queue: "repair" }]);
  assert.deepEqual([mature.report.rows, mature.report.pending, mature.report.pendingScope], [3, 0, "requested"]);
  const third = await predict(mature, [ticket("third")]);
  const all = await update(mature, third, [], true);
  assert.equal(all.report.pending, 1);
  assert.equal(all.report.pendingScope, undefined);
  const fourth = await predict(all, [ticket("fourth")]);
  const switched = await update(all, fourth, [], "requested");
  assert.equal(switched.report.pending, 1);
  assert.equal((await late(switched, third, [{ id: "third", queue: "repair" }])).report.pendingScope, "requested");
  await assert.rejects(late(switched, fourth, [{ id: "fourth", queue: "repair" }]), /outstanding/i);
});

test("a requested review at the 8 MiB boundary can mature into a replayable fit", async t => {
  const { root, file, predict, update, late } = await workspace(t);
  const item = { id: "late", text: "envelope received" };
  const size = (row: object) => Buffer.byteLength(JSON.stringify(row) + "\n");
  const limit = 8 * 1024 * 1024;
  const seed = [{ id: "s", text: "seed", queue: "post" }];
  let remaining = limit - size({ ...item, queue: null }) - size(seed[0]);
  for (let i = 0; remaining > 0; i++) {
    const row = { id: String(i), text: "previous" + i, queue: null };
    const available = remaining - size(row);
    const padding = available > 4000 && available < 4200 ? 3800 : Math.min(4000, available);
    row.text += ".".repeat(padding);
    seed.push(row);
    remaining -= size(row);
  }
  const policy = { minObservations: 1, minAgreement: { numerator: 1, denominator: 1 } };
  const initial = await routing.fitTextRoutes(root, (await file(seed)).path, policy);
  const packet = await predict(initial, [item]);
  const waiting = await update(initial, packet, [{ id: "late", queue: null }], "requested");
  assert.equal((await readFile(join(waiting.runDirectory, "training.jsonl"))).length, limit);
  const mature = await late(waiting, packet, [{ id: "late", queue: "post" }]);
  const training = join(mature.runDirectory, "training.jsonl");
  assert.equal((await readFile(training)).length, limit + 2);
  assert.equal(mature.report.pending, 0);
  assert.equal(mature.report.pendingScope, "requested");
  assert.equal(mature.report.resolved, 2);
  assert.equal((await predict(mature, [{ id: "new", text: "new package" }])).rows, 1);
  await assert.rejects(routing.fitTextRoutes(root, training, policy), /byte budget/i);

  const long = Array.from({ length: 10 }, (_, i) => ({ id: "bulk" + i, text: "bulk" + i + ".".repeat(4040) }));
  const another = await predict(mature, long);
  const more = await update(mature, another, [], true);
  const over = await late(more, another, long.map(({ id }) => ({ id, queue: "post" })));
  assert.equal(over.status, "reviews-recorded");
  assert.equal(over.reason, "training-byte-limit");
  assert.equal(over.report.resolved, long.length);
});

test("an oversized exported model retains verified labels in packet order without advancing the parent", async t => {
  const { root, initial, file, predict, update } = await workspace(t);
  const rows = Array.from({ length: 70 }, (_, i) => ({ id: String(i), text: "x".repeat(4000) + i, context: "desk" }));
  const batch = await predict(initial, rows);
  const pending = await update(initial, batch, rows.map(({ id }) => ({ id, queue: null })), "requested");
  const raw = rows.toReversed().map(({ id }) => JSON.stringify({ queue: "post", id })).join("\r\n");
  const labels = (await file([])).path;
  await writeFile(labels, raw);
  const apply = (digest: string) => routing.applyLateTextRouteReviews(root, pending.runDirectory, pending.fitSha256,
    batch.runDirectory, batch.predictionsSha256, labels, digest);
  const before = await readdir(join(root, "runs"));
  await assert.rejects(apply("f".repeat(64)), /digest/i);
  assert.deepEqual((await readdir(join(root, "runs"))).sort(), before.sort());
  const frozen = await apply(sha(raw));
  assert.equal(frozen.status, "reviews-recorded");
  assert.equal(frozen.reason, "model-source-byte-limit");
  assert.equal(Object.hasOwn(frozen, "fitSha256"), false);
  assert.deepEqual((await readdir(frozen.runDirectory)).sort(), ["labels.jsonl", "review.json", "reviewed-rows.jsonl"]);
  const refs = await readFile(join(frozen.runDirectory, "labels.jsonl"), "utf8");
  const evidence = await readFile(join(frozen.runDirectory, "reviewed-rows.jsonl"), "utf8");
  const review = await readFile(join(frozen.runDirectory, "review.json"), "utf8");
  assert.equal(refs, raw);
  assert.deepEqual(evidence.trimEnd().split("\n").map(line => JSON.parse(line)), rows.map(row => ({ ...row, queue: "post" })));
  assert.equal(frozen.reviewSha256, sha(review));
  assert.deepEqual(JSON.parse(review), { schemaVersion: 1, method: "text-route-reviewed-evidence@1", reason: "model-source-byte-limit",
    parentFitSha256: pending.fitSha256, predictionsSha256: batch.predictionsSha256, inputSha256: sha(await readFile(join(batch.runDirectory, "tickets.jsonl"))),
    labelsSha256: sha(raw), reviewedRowsSha256: sha(evidence), resolved: 70 });
  assert.equal((await apply(sha(raw))).reviewSha256, frozen.reviewSha256);
  assert.equal((await predict(pending, [{ id: "next", text: "next arrival" }])).rows, 1);
});

test("a 129th training queue produces review evidence, while a valid alternative on the same parent can still fit", async t => {
  const { root, file, predict, update, late } = await workspace(t);
  const seed = Array.from({ length: 128 }, (_, i) => ({ id: String(i), text: "seed " + i, queue: "desk " + i }));
  const fit = await routing.fitTextRoutes(root, (await file(seed)).path);
  const batch = await predict(fit, [{ id: "new", text: "additional category" }]);
  const parent = await update(fit, batch, [], true);
  const evidence = await late(parent, batch, [{ id: "new", queue: "new desk" }]);
  assert.equal(evidence.status, "reviews-recorded");
  assert.equal(evidence.reason, "training-queue-limit");
  assert.equal(evidence.report.resolved, 1);
  const repaired = await late(parent, batch, [{ id: "new", queue: "desk 11" }]);
  assert.equal(repaired.report.pending, 0);
  assert.equal(repaired.report.resolved, 129);
});
