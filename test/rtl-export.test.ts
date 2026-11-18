import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const fixture = new URL("../fixtures/logic/full-adder.json", import.meta.url);

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "ta-rtl-export-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const call = (args: string[], code = 0) => {
    const result = spawnSync(process.execPath, [entry, "--workspace", root, ...args], { encoding: "utf8", timeout: 8_000 });
    assert.ifError(result.error);
    assert.equal(result.status, code, result.stderr || result.stdout);
    return code === 2 ? result.stderr : JSON.parse(result.stdout);
  };
  return { root, call };
}

test("exports qualified logic as a portable SystemVerilog module and replays the byte identity", async (t) => {
  const { root, call } = await setup(t);
  const packet = JSON.parse(await readFile(fixture, "utf8"));
  packet.outputs[0].name = "wire";
  const source = join(root, "source.json");
  await writeFile(source, JSON.stringify(packet));
  const exported = call(["logic-export-rtl", source]);
  assert.equal(exported.status, "ready");
  const { build, runDirectory } = exported;
  assert.deepEqual(build.ports.inputs, [
    { name: "a", port: "ta_in_0" }, { name: "b", port: "ta_in_1" }, { name: "carryIn", port: "ta_in_2" },
  ]);
  assert.deepEqual(build.ports.outputs[0], { name: "wire", port: "ta_out_0" });
  const hdl = await readFile(join(runDirectory, "candidate.sv"), "utf8");
  assert.match(hdl, /module ta_candidate\(/u);
  assert.match(hdl, /assign ta_out_0 = \(\(ta_in_0 \^ ta_in_1\) \^ ta_in_2\);/u);
  assert.equal(createHash("sha256").update(hdl).digest("hex"), build.hdlSha256);
  await rm(source);
  const copied = join(root, "rtl-copied");
  await rename(runDirectory, copied);
  assert.deepEqual(call(["logic-rtl-replay", copied]).build, build);
  await writeFile(join(copied, "candidate.sv"), hdl + "\n");
  assert.match(call(["logic-rtl-replay", copied], 2), /differs/u);
});

test("a truth-table failure produces a witness and leaves no ready RTL", async (t) => {
  const { root, call } = await setup(t);
  const source = join(root, "broken.json");
  const packet = { schemaVersion: 1, inputs: ["a"], outputs: [{ name: "y", baseline: ["xor", "a", false], expected: "00" }] };
  await writeFile(source, JSON.stringify(packet));
  const result = call(["logic-export-rtl", source], 1);
  assert.equal(result.status, "rejected");
  assert.deepEqual(result.logic.outputs[0].candidate.firstMismatch, {
    index: 1, inputs: { a: true }, expected: false, actual: true,
  });
  await assert.rejects(readdir(join(root, "runs")), { code: "ENOENT" });
});
