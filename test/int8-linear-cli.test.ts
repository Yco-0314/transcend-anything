import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const example = fileURLToPath(new URL("../fixtures/int8-linear/two-channels.json", import.meta.url));

test("an operator selects a verified linear kernel for storage or arithmetic and can replay the receipt", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "ta-int8-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  function call(args: string[], status = 0) {
    const proc = spawnSync(process.execPath, [cli, "--workspace", workspace, ...args], { encoding: "utf8", timeout: 15_000 });
    assert.ifError(proc.error);
    assert.equal(proc.status, status, proc.stderr || proc.stdout);
    if (status === 2) {
      assert.equal(proc.stdout, "");
      return proc.stderr;
    }
    return JSON.parse(proc.stdout);
  }
  const small = call(["int8-linear-trial", example]);
  assert.equal(small.report.selection.kernel, "dense");
  const fast = call(["int8-linear-trial", example, "--optimize-for", "macs"]);
  assert.deepEqual(fast.report.selection, { objective: "macs", kernel: "sparse" });
  assert.equal(fast.report.sparse.macsPerVector, 2);
  assert.equal(fast.report.dense.macsPerVector, 8);
  assert.equal(fast.report.verification.outputsChecked, 4);
  assert.match(fast.receiptSha256, /^[0-9a-f]{64}$/);
  const moved = join(workspace, "copied-kernel");
  await rename(fast.runDirectory, moved);
  const replay = ["int8-linear-replay", moved, fast.receiptSha256];
  assert.deepEqual(call(replay).report, fast.report);
  assert.match(call(["int8-linear-measure", moved, fast.receiptSha256, "cc"], 2), /absolute executable path|Linux or macOS/i);
  const source = await readFile(join(moved, "sparse.c"), "utf8");
  await writeFile(join(moved, "sparse.c"), source.replace("ta_linear", "not_the_same_kernel"));
  assert.match(call(replay, 2), /sparse\.c/i);
  const packet = JSON.parse(await readFile(example, "utf8"));
  packet.expected[1][0]++;
  const badPath = join(workspace, "wrong.json");
  await writeFile(badPath, JSON.stringify(packet));
  const bad = call(["int8-linear-trial", badPath], 1);
  assert.equal(bad.report.selection.kernel, null);
  assert.deepEqual(bad.report.verification.firstMismatch, {
    vector: 1, output: 0, expected: -249, reference: -250, dense: -250, sparse: -250
  });
  assert.deepEqual(call(["int8-linear-replay", bad.runDirectory, bad.receiptSha256], 1), bad);
  const rejected = call(["int8-linear-measure", bad.runDirectory, bad.receiptSha256, "/nonexistent/compiler"], 1);
  assert.equal(rejected.report.selection.reason, "trial-rejected");
  assert.deepEqual(rejected.report.samples, []);
  const audit = ["int8-linear-measure-audit", rejected.runDirectory, rejected.receiptSha256, bad.runDirectory];
  const checked = call(audit);
  assert.equal(checked.status, "verified");
  assert.equal(checked.measuredStatus, "failed");
  assert.equal(checked.trialReceiptSha256, bad.receiptSha256);
  assert.deepEqual(checked.selection, rejected.report.selection);
  await writeFile(join(bad.runDirectory, "packet.json"), JSON.stringify({ ...packet, schemaVersion: 2 }));
  assert.match(call(["int8-linear-replay", bad.runDirectory, bad.receiptSha256], 2), /packet SHA-256/i);
  assert.match(call(audit, 2), /packet SHA-256/i);
  await writeFile(badPath, '{"schemaVersion":1,' + JSON.stringify(packet).slice(1));
  assert.match(call(["int8-linear-trial", badPath], 2), /duplicate/i);
  assert.match(call(["int8-linear-trial", example, "--optimize-for", "latency"], 2), /storage or macs/i);
});
