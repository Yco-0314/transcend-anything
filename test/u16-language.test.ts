import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const signature = (expression: string) => `fn map(x: u16) -> u16 { ${expression} }\n`;

function call(args: string[], cwd?: string) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", timeout: 10_000 });
  assert.ifError(result.error);
  return result;
}

async function directory(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), "ta-u16-language-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test("discovers the versioned u16 compiler in public help", () => {
  assert.match(call(["--help"]).stdout, /u16-compile <source\.u16>/u);
  const help = call(["u16-compile", "--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /ta-u16@1.*freestanding C11/u);
});

test("emits deterministic freestanding C for a local source file without a workspace or path-dependent bytes", async (t) => {
  const path = await directory(t);
  const expression = "(x << (x & 31)) + 0xffff";
  const source = signature(expression);
  await writeFile(join(path, "example.u16"), source);
  await writeFile(join(path, "renamed.u16"), source);
  const first = call(["u16-compile", "example.u16"], path);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stderr, "");
  assert.match(first.stdout, /^\/\* ta-u16@1 \*\//u);
  assert.match(first.stdout, /uint16_t map_u16\(uint16_t input\)/u);
  assert.match(first.stdout, /UINT32_C\(16\) \? .*<<.* : UINT32_C\(0\)/u);
  assert.doesNotMatch(first.stdout, /example\.u16|[\u0000\r]|\bmain\b|stdio/u);
  const second = call(["--workspace", join(path, "absent"), "u16-compile", join(path, "renamed.u16")]);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout, first.stdout);
  assert.deepEqual((await readdir(path)).sort(), ["example.u16", "renamed.u16"]);
  assert.equal(await readFile(join(path, "example.u16"), "utf8"), source);
});

test("invalid programs, extra output paths, and resource overflow leave source bytes intact and emit no C", async (t) => {
  const path = await directory(t);
  const input = join(path, "invalid.u16");
  const exceeded = signature("x").padEnd(16 * 1024 + 1);
  const malformed = [
    { data: signature("x + y"), message: /expected expression/u },
    { data: signature("x + 65536"), message: /outside u16/u },
    { data: signature("x") + "extra", message: /expected end of input/u },
    { data: signature("x ? 1"), message: /expected ":"/u },
    { data: signature("(".repeat(64) + "x" + ")".repeat(64)), message: /64 expression levels/u },
    { data: signature(Array.from({ length: 260 }, () => "1").join(" + ")), message: /512 tokens/u },
    { data: exceeded, message: /byte budget/u },
    { data: Buffer.concat([Buffer.from(signature("x")), Buffer.from([0xff])]), message: /UTF-8/u },
  ];
  for (const { data, message } of malformed) {
    await writeFile(input, data);
    const failed = call(["u16-compile", input]);
    assert.equal(failed.status, 2, failed.stderr);
    assert.equal(failed.stdout, "");
    assert.match(failed.stderr, message);
    assert.deepEqual(await readFile(input), Buffer.from(data));
  }

  const source = signature("x").padEnd(16 * 1024);
  await writeFile(input, source);
  assert.equal(call(["u16-compile", input]).status, 0);
  const explicitOutput = call(["u16-compile", input, input]);
  assert.equal(explicitOutput.status, 2);
  assert.equal(explicitOutput.stdout, "");
  assert.match(explicitOutput.stderr, /Usage: ta u16-compile/u);
  assert.equal(await readFile(input, "utf8"), source);
  assert.deepEqual(await readdir(path), ["invalid.u16"]);
});

test("selects a Linux Kbuild translation unit and preserves the original C11 bytes", async (t) => {
  const cwd = await directory(t);
  const input = join(cwd, "owned.u16");
  await writeFile(input, signature("x < 10 ? ~(x << 2) : -x"));
  const legacy = call(["u16-compile", input]);
  assert.equal(createHash("sha256").update(legacy.stdout).digest("hex"),
    "ce6cff1eeebbbe49918a0a08901bd9d08e70c49447d98effb45b557b66225fd7");
  const c11 = call(["u16-compile", "--target", "c11", input]);
  assert.equal(c11.status, 0, c11.stderr);
  assert.equal(c11.stdout, legacy.stdout);
  const kernel = call(["u16-compile", "--target", "linux-kernel", input]);
  assert.equal(kernel.status, 0, kernel.stderr);
  assert.match(kernel.stdout, /#include <linux\/types\.h>/);
  assert.match(kernel.stdout, /u16 map_u16\(u16 input\);/);
  assert.match(kernel.stdout, /u16 map_u16\(u16 input\)\n\{/);
  assert.doesNotMatch(kernel.stdout, /stdint|UINT32_C|\bmain\b/);
  assert.match(kernel.stdout, /< 16U \? /);
  for (const args of [["--target", "unknown-abi", input], ["--target", "linux-kernel"], ["--target"]]) {
    const failure = call(["u16-compile", ...args]);
    assert.equal(failure.status, 2);
    assert.equal(failure.stdout, "");
    assert.match(failure.stderr, /Usage: ta u16-compile/);
  }
});
