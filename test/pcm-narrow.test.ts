import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { link, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { catalogOf } from "../src/probe-input.ts";

const entry = fileURLToPath(new URL("../examples/pcm-narrow.mjs", import.meta.url));
const run = (...args: string[]) => spawnSync(process.execPath, [entry, ...args], { encoding: "utf8" });

function signedBytes(samples: number[], bytes: number) {
  const buffer = Buffer.alloc(samples.length * bytes);
  samples.forEach((sample, index) => buffer.writeIntLE(sample, index * bytes, bytes));
  return buffer;
}

test("both PCM catalogs distinguish the six signed rounding behaviors", () => {
  for (const bits of [24, 32]) {
    const result = run("catalog", String(bits));
    assert.equal(result.status, 0, result.stderr);
    const {catalog} = catalogOf(Buffer.from(result.stdout));
    assert.deepEqual(catalog.candidates, ["floor", "zero", "even", "away", "up", "down"]);
    const signatures = catalog.candidates.map((_, at) => catalog.probes.map(p => p.outcomes[at]).join("/"));
    assert.equal(new Set(signatures).size, 6);
    for (const p of catalog.probes) {
      assert.match(p.id, /^d\d+$/);
      assert.ok(Number(p.id.slice(1)) < 2 ** bits);
      assert.ok(p.outcomes.every(s => /^d\d+$/.test(s) && Number(s.slice(1)) < 65536));
    }
  }
});

test("raw delivery preserves exact signed ties, saturation and streaming frame boundaries", async t => {
  const root = await mkdtemp(join(tmpdir(), "ta-pcm-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  const tieResults = {
    floor: [-2,-1,0,1], zero: [-1,0,0,1], even: [-2,0,0,2],
    away: [-2,-1,1,2], up: [-1,0,1,2], down: [-2,-1,0,1],
  };
  for (const bits of [24, 32]) {
    const step = 2 ** (bits - 16);
    const next = [-1.5, -0.5, 0.5, 1.5].map(v => v * step);
    const frames = [-(2 ** (bits - 1)), ...next, 2 ** (bits - 1) - 1];
    const multiples = Array.from({length:22001}, (_, i) => (i % 401 - 200));
    const source = join(root, `input-${bits}`);
    await writeFile(source, signedBytes([...frames, ...multiples.map(v => v * step)], bits / 8));
    for (const [rule, ties] of Object.entries(tieResults)) {
      const dest = join(root, `${bits}-${rule}`);
      const r = run("convert", String(bits), rule, source, dest);
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(await readFile(dest), signedBytes([-32768, ...ties, 32767, ...multiples], 2));
    }
  }
});

test("empty input succeeds and failed conversions leave existing files intact", async t => {
  const root = await mkdtemp(join(tmpdir(), "ta-pcm-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  const input = join(root, "input");
  const out = join(root, "output");
  await writeFile(input, Buffer.alloc(0));
  assert.equal(run("convert", "24", "even", input, out).status, 0);
  assert.equal((await readFile(out)).length, 0);
  await writeFile(input, Buffer.alloc(65537, 7));
  await link(input, join(root, "alias"));
  for (const destination of [input, out, join(root, "alias")]) {
    assert.notEqual(run("convert", "24", "floor", input, destination).status, 0);
  }
  assert.equal((await readFile(out)).length, 0);
  assert.deepEqual(await readFile(input), Buffer.alloc(65537, 7));
  assert.notEqual(run("convert", "24", "floor", input, join(root, "new")).status, 0);
  assert.deepEqual((await readdir(root)).sort(), ["alias", "input", "output"]);
});

test("repeat emits signed little-endian words within both inclusive frame and width limits", () => {
  for (const bits of [24, 32]) {
    for (const [sample, frames] of [[-(2 ** (bits - 1)), 1], [2 ** (bits - 1) - 1, 65536]]) {
      const r = spawnSync(process.execPath, [entry, "repeat", String(bits), String(sample), String(frames)]);
      assert.equal(r.status, 0, r.stderr.toString());
      assert.deepEqual(r.stdout, signedBytes(Array(frames).fill(sample), bits / 8));
    }
  }
  for (const [width, value, frames] of [
    ["24","8388608","1"], ["32","-2147483649","1"], ["24","1e3","1"], ["24","-","1"],
    ["24","1","0"], ["32","-2","65537"], ["24","0","0x10"], ["16","1","1"],
  ]) {
    assert.equal(run("repeat", width, value, frames).status, 2);
  }
});

test("a repeated negative half-step reveals the first changing signed output, with hashes", async t => {
  const root = await mkdtemp(join(tmpdir(), "ta-repeat-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  const src = join(root, "repeated");
  const obs = join(root, "observed");
  const hash = (raw: Buffer) => createHash("sha256").update(raw).digest("hex");
  for (const width of [24,32]) {
    const sample = -1.5 * (2 ** (width - 16));
    const input = signedBytes(Array(5).fill(sample), width / 8);
    await writeFile(src, input);
    for (const [values, changed] of [[[-2,-2,-1,-2,-1], true], [[-2,-2,-2,-2,-2], false]] as const) {
      const output = signedBytes([...values], 2);
      await writeFile(obs, output);
      const r = run("check-repeat", String(width), src, obs);
      assert.equal(r.status, changed ? 1 : 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), {
        schemaVersion:1, status:changed ? "context-dependent" : "constant-on-probe", width, frames:5,
        signedInput:sample, inputSha256:hash(input), outputSha256:hash(output),
        firstOutput:{frame:0,value:-2}, firstDifferentOutput:changed ? {frame:2,value:-1} : null,
      });
    }
  }
});

test("check-repeat rejects malformed geometry and nonconstant input even after an output change", async t => {
  const root = await mkdtemp(join(tmpdir(), "ta-repeat-invalid-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  const src = join(root, "input"), obs = join(root, "observed");
  for (const [input, output] of [[Buffer.alloc(0),Buffer.alloc(0)], [Buffer.alloc(4),Buffer.alloc(2)],
    [Buffer.alloc(6),Buffer.alloc(3)], [Buffer.alloc(6),Buffer.alloc(6)],
    [Buffer.alloc(196611),Buffer.alloc(131074)], [Buffer.alloc(3),Buffer.alloc(131074)],
    [signedBytes([0,0,1],3),signedBytes([4,5,5],2)]]) {
    await writeFile(src,input);
    await writeFile(obs,output);
    const r = run("check-repeat","24",src,obs);
    assert.equal(r.status,2,r.stderr);
    assert.equal(r.stdout,"");
  }
});
