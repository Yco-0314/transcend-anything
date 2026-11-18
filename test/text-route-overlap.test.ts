import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

test("blind prediction counts equal model inputs after removing unknown tokens and keeps all tickets", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "ta-routing-overlap-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const run = (args: string[]) => {
    const proc = spawnSync(process.execPath, [cli, "--workspace", workspace, ...args], { encoding: "utf8", timeout: 15000 });
    assert.ifError(proc.error);
    assert.equal(proc.status, 0, proc.stderr);
    return JSON.parse(proc.stdout);
  };
  const train = join(workspace, "training.jsonl"), tickets = join(workspace, "tickets.jsonl");
  await writeFile(train, [
    { id: "one", text: "invoice parcel", topic: "support", queue: "billing" },
    { id: "two", text: "parcel parcel repair", topic: "orders", queue: "post" },
    { id: "pending", text: "horizon", queue: null },
  ].map(row => JSON.stringify(row)).join("\n"));
  const fit = run(["text-route-fit", train]);
  const batch = [
    { id: "a", text: "invoice parcel noon", topic: "support" },
    { id: "b", text: "ＰＡＲＣＥＬ invoice march", topic: "support" },
    { id: "c", text: "invoice parcel nine", topic: "orders" },
    { id: "d", text: "invoice parcel parcel ten", topic: "support" },
    { id: "e", text: "crimson", topic: "unseen" },
    { id: "f", text: "amber", topic: "elsewhere" },
    { id: "g", text: "emerald", topic: "support" },
  ];
  await writeFile(tickets, batch.map(row => JSON.stringify(row)).join("\n"));
  const predicted = run(["text-route-predict", fit.runDirectory, fit.fitSha256, tickets]);
  assert.equal(predicted.rows, 7);
  assert.deepEqual(predicted.featureOverlap, { matchedTrainingRows: 2, repeatedWithinBatchRows: 2,
    distinctPredictionVectors: 5, noKnownTokensRows: 2 });
});
