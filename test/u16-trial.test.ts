import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const program = (expr: string) => "fn map(x: u16) -> u16 { " + expr + " }\n";
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

test("u16 trial reports repairs, regressions and first counterexamples over the full reference domain and replays the exact generated sources", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ta-u16-qualify-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const base = join(root, "original.u16"), candidate = join(root, "revision.u16"), truth = join(root, "truth.bin");
  const invoke = (args: string[], expected: number) => {
    const proc = spawnSync(process.execPath, [cli, "--workspace", root, ...args], { encoding: "utf8", timeout: 15000 });
    assert.ifError(proc.error);
    assert.equal(proc.status, expected, proc.stderr || proc.stdout);
    if (expected === 2) {
      assert.equal(proc.stdout, "");
      return proc.stderr;
    }
    return JSON.parse(proc.stdout);
  };
  const values = Buffer.alloc(131072);
  for (let i = 0; i < 65536; i++) values.writeUInt16LE(Math.min(i + 1, 255), i * 2);
  await writeFile(truth, values);
  await writeFile(base, program("x + 1 > 255 ? 255 : x + 1"));
  await writeFile(candidate, program("x >= 255 ? 255 : x + 1"));
  const trial = () => ["u16-trial", base, candidate, truth];
  const saved = invoke(trial(), 0);
  assert.equal(saved.report.status, "repaired");
  assert.equal(saved.report.inputs, 65536);
  assert.equal(saved.report.referenceSha256, digest(values));
  assert.equal(saved.report.candidate.outputSha256, digest(values));
  assert.equal(saved.report.candidate.mismatches, 0);
  assert.deepEqual(saved.report.baseline.firstMismatch, { input: 65535, expected: 255, actual: 0 });
  assert.deepEqual([saved.report.fixed, saved.report.regressed], [1, 0]);
  assert.equal(invoke(["u16-trial", candidate, candidate, truth], 0).report.status, "equivalent");
  await writeFile(candidate, program("x == 43123 ? 8 : (x >= 255 ? 255 : x + 1)"));
  const bad = invoke(trial(), 1);
  assert.equal(bad.report.status, "rejected");
  assert.deepEqual([bad.report.fixed, bad.report.regressed], [1, 1]);
  assert.deepEqual(bad.report.candidate.firstMismatch, { input: 43123, expected: 255, actual: 8 });
  assert.equal(invoke(["u16-trial-replay", bad.runDirectory], 1).report.status, "rejected");
  const archives = await readdir(join(root, "runs"));
  await writeFile(truth, values.subarray(1));
  assert.match(invoke(trial(), 2), /131072/u);
  await writeFile(truth, Buffer.concat([values, Buffer.of(0)]));
  invoke(trial(), 2);
  assert.deepEqual(await readdir(join(root, "runs")), archives);
  for (const path of [base, candidate, truth]) await rm(path);
  const moved = join(root, "moved");
  await rename(saved.runDirectory, moved);
  assert.deepEqual(invoke(["u16-trial-replay", moved], 0).report, saved.report);
  const kernel = join(moved, "candidate.kernel.c");
  const generated = await readFile(kernel);
  assert.equal(digest(generated), saved.report.candidate.kernelCSha256);
  await writeFile(kernel, Buffer.concat([generated, Buffer.from(" ")]));
  assert.match(invoke(["u16-trial-replay", moved], 2), /differ|mismatch/i);
});
