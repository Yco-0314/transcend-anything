import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { executeImprovement } from "../src/improvement-domains.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const sha = (value: Buffer) => createHash("sha256").update(value).digest("hex");

test("a frozen training batch yields a deployable route and blind paired predictions", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ta-text-route-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  function run(args: string[], code = 0) {
    const proc = spawnSync(process.execPath, [cli, "--workspace", root, ...args], { encoding: "utf8", timeout: 12000 });
    assert.ifError(proc.error);
    assert.equal(proc.status, code, proc.stderr || proc.stdout);
    if (code !== 0) { assert.equal(proc.stdout, ""); return proc.stderr; }
    return JSON.parse(proc.stdout);
  }
  async function batch(name: string, rows: unknown[]) {
    const path = join(root, name);
    await writeFile(path, rows.map((row) => JSON.stringify(row)).join("\r\n"));
    return path;
  }
  const training = await batch("train", [
    { id: "a", topic: "help", text: "Invoice credit", queue: "billing" },
    { id: "b", topic: "help", text: "Invoice receipt", queue: "billing" },
    { id: "c", topic: "help", text: "Delivery parcel", queue: "post" },
    { id: "d", text: "No assessment", queue: null },
  ]);
  const fit = run(["text-route-fit", training]);
  const artifact = JSON.parse(await readFile(join(fit.runDirectory, "candidate.json"), "utf8"));
  const baseline = JSON.parse(await readFile(join(fit.runDirectory, "baseline.json"), "utf8"));
  const restored = join(root, "relocated");
  await rename(fit.runDirectory, restored);
  await rm(training);
  const input = { topic: "help", text: "Ｄｅｌｉｖｅｒｙ parcel arrival" };
  const tickets = await batch("tickets", [{ id: "new", ...input }, { id: "second", text: "invoice query" }]);
  const predict = (path: string, digest = fit.fitSha256) => ["text-route-predict", restored, digest, path];
  const frozen = run(predict(tickets));
  const packet = await readFile(join(frozen.runDirectory, "predictions.json"));
  assert.equal(sha(packet), frozen.predictionsSha256);
  assert.deepEqual(JSON.parse(packet.toString()).rows, [
    { id: "new", baseline: "billing", candidate: "post" },
    { id: "second", baseline: "billing", candidate: "billing" },
  ]);
  assert.deepEqual(await executeImprovement("coding", baseline, input), { queue: "billing" });
  assert.deepEqual(await executeImprovement("coding", artifact, input), { queue: "post" });
  assert.deepEqual(await executeImprovement("coding", artifact, { text: "Novel feature" }), { queue: "billing" });
  assert.equal(run(predict(tickets)).predictionsSha256, frozen.predictionsSha256);
  const archives = await readdir(join(root, "runs"));
  for (const row of [
    { id: "a", text: "Some new title" }, { id: "copy", topic: "other", text: "ＡＳＳＥＳＳＭＥＮＴ — no" },
    { id: "label-leak", text: "labelled", queue: "billing" },
  ]) run(predict(await batch("bad", [row])), 2);
  run(predict(tickets, "f".repeat(64)), 2);
  await writeFile(join(restored, "candidate.json"), '{"source":"throw 42"}');
  run(predict(tickets), 2);
  assert.deepEqual(await readdir(join(root, "runs")), archives);
  const bad = join(root, "bad");
  await writeFile(bad, '{"id":"dup","text":"x","queue":"a","qu\\u0065ue":"b"}');
  run(["text-route-fit", bad], 2);
  await writeFile(bad, Buffer.from([0xff]));
  run(["text-route-fit", bad], 2);
});

test("a refit learns only the reviewed subset of a replayed blind batch and preserves parent and label identities", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ta-text-refit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = (args: string[], code = 0) => {
    const r = spawnSync(process.execPath, [cli, "--workspace", root, ...args], { encoding: "utf8" });
    assert.equal(r.status, code, r.stderr || r.stdout);
    return code ? r.stderr : JSON.parse(r.stdout);
  };
  const write = async (name: string, rows: object[]) => {
    const file = join(root, name);
    await writeFile(file, rows.map(r => JSON.stringify(r)).join("\n"));
    return file;
  };
  const fit = run(["text-route-fit", await write("train", [{ id: "a", text: "refund ticket", queue: "accounts" }])]);
  const tickets = await write("blind", [{ id: "b", text: "missing parcel tracking" }, { id: "c", text: "no decision" }, { id: "d", text: "not reviewed" }]);
  const pred = run(["text-route-predict", fit.runDirectory, fit.fitSha256, tickets]);
  const labels = await write("labels", [{ id: "c", queue: null }, { id: "b", queue: "shipping" }]);
  const labelSha = sha(await readFile(labels));
  const update = (path: string, dig: string) => ["text-route-update", fit.runDirectory, fit.fitSha256, pred.runDirectory, pred.predictionsSha256, path, dig];
  const next = run(update(labels, labelSha));
  assert.equal(next.report.rows, 3);
  assert.equal(next.report.unresolved, 1);
  const record = await readFile(join(next.runDirectory, "update.json"));
  assert.equal(sha(record), next.updateSha256);
  assert.deepEqual(JSON.parse(record.toString()), { schemaVersion: 1, method: "text-route-refit@1", parentFitSha256: fit.fitSha256,
    predictionsSha256: pred.predictionsSha256, labelsSha256: labelSha, childFitSha256: next.fitSha256, predicted: 3, reviewed: 2, resolved: 1 });
  const future = await write("future", [{ id: "e", text: "parcel tracking unavailable" }]);
  for (const [arm, expected] of [[fit, "accounts"], [next, "shipping"]] as const) {
    const out = run(["text-route-predict", arm.runDirectory, arm.fitSha256, future]);
    const prediction = JSON.parse(await readFile(join(out.runDirectory, "predictions.json"), "utf8"));
    assert.equal(prediction.rows[0].candidate, expected);
  }
  assert.equal(run(update(labels, labelSha)).fitSha256, next.fitSha256);
  for (const ticket of [
    { id: "d", text: "different sentence reusing a previous ID" },
    { id: "new-id", topic: "new-topic", text: "REVIEWED — not" },
  ]) {
    const reused = await write("prior-exposure", [ticket]);
    run(["text-route-predict", next.runDirectory, next.fitSha256, reused], 2);
  }
  const grandchildren = run(["text-route-predict", next.runDirectory, next.fitSha256, future]);
  const newerLabel = await write("more-reviews", [{ id: "e", queue: "shipping" }]);
  const third = run(["text-route-update", next.runDirectory, next.fitSha256, grandchildren.runDirectory,
    grandchildren.predictionsSha256, newerLabel, sha(await readFile(newerLabel))]);
  run(["text-route-predict", third.runDirectory, third.fitSha256, await write("again", [{ id: "d", text: "unused clock ticket" }])], 2);
  await writeFile(join(next.runDirectory, "unreviewed.sha256"), "");
  run(["text-route-predict", next.runDirectory, next.fitSha256, future], 2);
  run(update(labels, "0".repeat(64)), 2);
  const alien = await write("alien", [{ id: "unknown-id", queue: "shipping" }]);
  run(update(alien, sha(await readFile(alien))), 2);
  await writeFile(join(pred.runDirectory, "tickets.jsonl"), '{"id":"b","text":"silently rewritten"}');
  run(update(labels, labelSha), 2);
});
