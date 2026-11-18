import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { initializeImprovement, runImprovement, observeImprovement } from "../src/improvement.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

test("a routing ledger requests clean, traceable samples for reviewed errors and abstains on label conflict", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ta-collect-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", root]);
  const obj = "support";
  await initializeImprovement(root, obj, { domain: "workflow", artifact: { defaultQueue: "general", rules: [] },
    cases: [{ id: "anchor", input: { topic: "billing" }, expected: { queue: "general" } }] });
  const file = join(root, "source.jsonl");
  const frozen = join(root, "catalog.json");
  const stream = [
    { topic: "billing", text: "already protected" }, { topic: "returns", text: "  Cafe\u0301   换货\t" },
    { topic: "returns", text: "Café 换货" }, { topic: "returns", text: "seen before" },
    { topic: "repair", text: "service   request" }, { topic: "other", text: "ordinary ticket" },
  ].map((row) => JSON.stringify(row)).join("\r\n");
  await writeFile(file, stream);
  const manifest = { schemaVersion: 1, budget: 4, sources: [{ id: "desk", path: "source.jsonl", sha256: sha(stream) }] };
  await writeFile(frozen, JSON.stringify(manifest));
  const invoke = () => spawnSync(process.execPath, [cli, "--workspace", root, "improvement-collect", obj, frozen],
    { encoding: "utf8", timeout: 10000 });
  const collect = () => {
    const result = invoke();
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  await rm(file);
  const empty = collect();
  assert.deepEqual(empty.report.rows, []);
  assert.deepEqual(empty.report.sources, []);
  await writeFile(file, stream);
  for (const [topic, priority, queue] of [["billing", "", "discard"], ["returns", "normal", "returns-desk"],
    ["repair", "standard", "repair-desk"], ["repair", "urgent", "dispatch"]]) {
    const input = { topic, ...(priority ? { priority } : {}), text: "seen before" };
    const saved = await runImprovement(root, obj, input);
    await observeImprovement(root, obj, saved.id, { source: "first-review", expected: { queue },
      baseline: { accepted: false, protectedPass: true } });
  }
  const collection = collect();
  assert.deepEqual(JSON.parse(await readFile(join(collection.runDirectory, "report.json"), "utf8")), collection.report);
  assert.deepEqual(collect().report, collection.report);
  const { rows } = collection.report;
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(({ topic, suggestedQueue }) => [topic, suggestedQueue]),
    [["repair", null], ["returns", "returns-desk"]]);
  assert.equal(rows[1].text, "Café 换货");
  assert.equal(rows[1].id, sha(JSON.stringify(["returns", rows[1].text])));
  const ref = rows[1].source;
  assert.equal(ref.id, "desk");
  assert.equal(ref.line, 2);
  assert.deepEqual(JSON.parse(Buffer.from(stream).subarray(ref.byteOffset, ref.byteOffset + ref.sizeBytes).toString()),
    { topic: "returns", text: "  Cafe\u0301   换货\t" });
  await runImprovement(root, obj, { topic: "returns", text: rows[1].text });
  assert.equal(collect().report.rows.length, 1);
  const replay = (digest = collection.reportSha256) => spawnSync(process.execPath, [cli, "--workspace", root,
    "improvement-collect-replay", collection.runDirectory, root, digest], { encoding: "utf8" });
  assert.equal(collection.reportSha256, sha(await readFile(join(collection.runDirectory, "report.json"))));
  const restored = replay();
  assert.equal(restored.status, 0, restored.stderr);
  assert.deepEqual(JSON.parse(restored.stdout).report, collection.report);
  assert.equal(replay("0".repeat(64)).status, 2);
  const before = await readdir(join(root, "runs"));
  for (const bad of [stream + "\n", stream + "\n{}", Buffer.concat([Buffer.from(stream + "\n"), Buffer.of(255)]),
    "x".repeat(20 * 1024)]) {
    await writeFile(file, bad);
    const failed = invoke();
    assert.equal(failed.status, 2);
    assert.equal(failed.stdout, "");
    assert.equal(replay().status, 2);
  }
  assert.deepEqual(await readdir(join(root, "runs")), before);
});

test("a frozen exploration budget can discover previously unreviewed topics and never assigns them automatic queue labels", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ta-explore-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", root]);
  await initializeImprovement(root, "route", { domain: "workflow", artifact: { defaultQueue: "general", rules: [] },
    cases: [{ id: "frozen", input: { topic: "seed", text: "taken" }, expected: { queue: "general" } }] });
  const tickets = [["seed", "taken"], ["returns", "one"], ["returns", "two"], ["returns", "three"],
    ["billing", "refund"], ["billing", "payment"], ["growth", "signup"], ["growth", "signup"]];
  const corpus = tickets.map(([topic, text]) => JSON.stringify({ topic, text })).join("\n");
  await writeFile(join(root, "tickets.jsonl"), corpus);
  const sources = [{ id: "desk", path: "tickets.jsonl", sha256: sha(corpus) }];
  const manifest = join(root, "sources.json");
  async function call(budget: number, exploreBudget: number) {
    await writeFile(manifest, JSON.stringify({ schemaVersion: 2, budget, exploreBudget, sources }));
    return spawnSync(process.execPath, [cli, "--workspace", root, "improvement-collect", "route", manifest],
      { encoding: "utf8" });
  }
  for (const invalid of [0, 3, 0.5]) assert.equal((await call(2, invalid)).status, 2);
  const unseen = await call(2, 2);
  assert.equal(unseen.status, 0, unseen.stderr);
  const first = JSON.parse(unseen.stdout).report;
  const firstTopics = ["returns", "billing", "growth"].sort((a, b) => sha(a).localeCompare(sha(b))).slice(0, 2);
  assert.deepEqual(first.rows.map(({ topic }) => topic), firstTopics);
  assert.ok(first.rows.every(({ reason, suggestedQueue }) => reason === "exploration" && suggestedQueue === null));
  const failed = await runImprovement(root, "route", { topic: "returns", priority: "urgent" });
  await observeImprovement(root, "route", failed.id, { source: "review", expected: { queue: "return-help" },
    baseline: { accepted: false, protectedPass: true } });
  const mixed = JSON.parse((await call(4, 2)).stdout).report;
  assert.deepEqual(mixed.rows.map(({ reason }) => reason), ["reviewed-failure", "reviewed-failure", "exploration", "exploration"]);
  assert.deepEqual(mixed.rows.slice(0, 2).map(({ suggestedQueue }) => suggestedQueue), ["return-help", "return-help"]);
  assert.deepEqual(mixed.rows.slice(2).map(({ topic }) => topic).sort(), ["billing", "growth"]);
  const spare = JSON.parse((await call(6, 5)).stdout).report.rows;
  assert.equal(spare.length, 6);
  assert.equal(new Set(spare.map(({ id }) => id)).size, 6);
  assert.equal(spare.filter(({ reason }) => reason === "exploration").length, 3);
  const moved = JSON.parse((await call(4, 2)).stdout);
  const replay = spawnSync(process.execPath, [cli, "--workspace", root, "improvement-collect-replay", moved.runDirectory,
    root, moved.reportSha256], { encoding: "utf8" });
  assert.equal(replay.status, 0, replay.stderr);
  assert.deepEqual(JSON.parse(replay.stdout).report, mixed);
});
