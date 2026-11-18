import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const packet = { schemaVersion: 1, weights: [[2, -3, 0, 0, 8], [2, -3, 0, 0, -8]],
  bias: [101, -30], inputs: [[0, 0, 0, 0, 0]], expected: [[101, -30]] };

function call(root: string, args: string[], status = 0) {
  const result = spawnSync(process.execPath, [cli, "--workspace", root, ...args], { encoding: "utf8", timeout: 15000 });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr || result.stdout);
  if (status === 2) {
    assert.equal(result.stdout, "");
    return result.stderr;
  }
  return JSON.parse(result.stdout);
}

test("generate two weight-specific kernels from a bound trial and replay the independently movable archives", async t => {
  const root = await mkdtemp(join(tmpdir(), "ta-int8-synthesis-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = join(root, "input.json");
  await writeFile(input, JSON.stringify(packet));
  const trial = call(root, ["int8-linear-trial", input]);
  const make = ["int8-linear-synthesize", trial.runDirectory, trial.receiptSha256];
  const result = call(root, make);
  assert.equal(result.report.status, "generated");
  assert.equal(result.report.plan.sharedReuses, 1);
  assert.equal(result.report.plan.factored.multiplications, 4);
  assert.equal(call(root, make).receiptSha256, result.receiptSha256);
  const moved = join(root, "synthesis"), original = join(root, "parent");
  await rename(result.runDirectory, moved);
  await rename(trial.runDirectory, original);
  await rm(input);
  const replay = ["int8-linear-synthesis-replay", moved, result.receiptSha256, original];
  assert.deepEqual(call(root, replay), { ...result, runDirectory: await realpath(moved) });
  const before = await readdir(join(root, "runs"));
  assert.match(call(root, ["int8-linear-synthesize", original, "0".repeat(64)], 2), /SHA-256/i);
  assert.deepEqual(await readdir(join(root, "runs")), before);
  for (const file of ["direct.c", "factored.c", "verify.c", "report.json", "receipt.json"]) {
    const path = join(moved, file), bytes = await readFile(path);
    await writeFile(path, Buffer.concat([bytes, Buffer.from(" ")]));
    assert.match(call(root, replay, 2), /differ|budget/i);
    await writeFile(path, bytes);
  }
  await writeFile(join(original, "packet.json"), "{}");
  assert.match(call(root, replay, 2), /packet SHA-256/i);
});

test("a failed reference trial withholds both kernels and returns its counterexample before creating a run", async t => {
  const root = await mkdtemp(join(tmpdir(), "ta-int8-rejected-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "bad.json");
  await writeFile(file, JSON.stringify({ ...packet, expected: [[0, 0]] }));
  const bad = call(root, ["int8-linear-trial", file], 1);
  const before = await readdir(join(root, "runs"));
  const res = call(root, ["int8-linear-synthesize", bad.runDirectory, bad.receiptSha256], 1);
  assert.deepEqual(res.report.firstMismatch, bad.report.verification.firstMismatch);
  assert.equal(res.report.status, "trial-failed");
  assert.equal(res.runDirectory, null);
  assert.deepEqual(await readdir(join(root, "runs")), before);
});

test("the portable verifier detects a lost coefficient even when all supplied inputs are zero",
    { skip: !existsSync("/usr/bin/cc") }, async t => {
  const root = await mkdtemp(join(tmpdir(), "ta-int8-compiled-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "trial.json");
  await writeFile(file, JSON.stringify(packet));
  const trial = call(root, ["int8-linear-trial", file]);
  const build = call(root, ["int8-linear-synthesize", trial.runDirectory, trial.receiptSha256]);
  const cwd = build.runDirectory;
  function run(cmd: string, args: string[], status = 0) {
    const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: 15000 });
    assert.ifError(r.error);
    assert.equal(r.status, status, r.stderr || r.stdout);
    return r.stdout;
  }
  const compile = (source: string) => run("/usr/bin/cc", ["-std=c11", "-pedantic-errors", "-Wall", "-Wextra", "-Werror",
    "-O2", source, "verify.c", "-o", "check"]);
  for (const kernel of ["direct.c", "factored.c"]) {
    compile(kernel);
    const proof = JSON.parse(run("./check", []));
    assert.equal(proof.status, "passed");
    assert.equal(proof.checkedOutputs, (1 + 1 + 5 + 2) * 2);
    assert.equal(proof.checkedOutputs, build.report.nativeCheck.outputs);
  }
  await writeFile(join(cwd, "wrong.c"), [
    "#include <stdint.h>",
    "void ta_linear(const int8_t *x, int32_t *y) {",
    " y[0] = 101 + 2*x[0] - 3*x[1]; y[1] = -30 + 2*x[0] - 3*x[1] - 8*x[4];",
    "}", ""
  ].join("\n"));
  compile("wrong.c");
  const mismatch = JSON.parse(run("./check", [], 1));
  assert.deepEqual([mismatch.status, mismatch.family, mismatch.vector, mismatch.output, mismatch.expected, mismatch.actual],
    ["failed", "basis", 4, 0, 109, 101]);
});

test("new trials and synthesis both require exact integer literals and legacy receipts remain readable", async t => {
  const { createHash } = await import("node:crypto");
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  const root = await mkdtemp(join(tmpdir(), "ta-int8-rounded-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "packet.json");
  const exact = JSON.stringify(packet).replace("[[2,", "[[2.00e0,");
  await writeFile(path, exact);
  const source = call(root, ["int8-linear-trial", path]);
  const rounded = exact.replace("2.00e0", "2.00000000000000000001");
  await writeFile(path, rounded);
  assert.match(call(root, ["int8-linear-trial", path], 2), /integer|round/i);
  // The v1 producer bound raw packet bytes, then evaluated the ordinary JSON numeric value.
  const receiptPath = join(source.runDirectory, "receipt.json");
  const bytes = (await readFile(receiptPath, "utf8")).replace(hash(exact), hash(rounded));
  await writeFile(receiptPath, bytes);
  await writeFile(join(source.runDirectory, "packet.json"), rounded);
  assert.equal(call(root, ["int8-linear-replay", source.runDirectory, hash(bytes)]).report.status, "passed");
  assert.match(call(root, ["int8-linear-synthesize", source.runDirectory, hash(bytes)], 2), /integer|round/i);
});
