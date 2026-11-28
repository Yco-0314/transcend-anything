import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../examples/pcm-stream.mjs", import.meta.url));
const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], {encoding: "utf8"});

function observations(samples: number[], bits: number, segment = samples.length) {
  return samples.map((sample, index) => {
    const offset = index % segment;
    const size = Math.min(segment, samples.length - index + offset);
    const value = (bits === 32 ? Math.fround(sample) : sample) / 2 ** (bits - 16);
    let out = Math.round(value);
    if (offset >= size - size % 16 && Math.abs(out - value) === 0.5 && out % 2 !== 0) out--;
    return Math.min(32767, Math.max(-32768, out));
  });
}

function encode(values: number[], bytes: number) {
  const buffer = Buffer.alloc(values.length * bytes);
  values.forEach((v, index) => buffer.writeIntLE(v, index * bytes, bytes));
  return buffer;
}

for (const width of [24, 32]) {
  test(`learns a contextual ${width}-bit rule from selected experiments and applies packet boundaries`, async t => {
    const root = await mkdtemp(join(tmpdir(), "ta-stream-"));
    t.after(() => rm(root, {recursive: true, force: true}));
    const train = join(root, "train.json"), fit = join(root, "fit.json"), input = join(root, "input.raw");
    const streams: {samples: number[], observed: number[]}[] = [];
    let previousCount = Infinity;
    for (let round = 0; ; round++) {
      assert.ok(round < 16, "planner must distinguish the synthetic target");
      const raw = JSON.stringify({schemaVersion: 1, streams});
      await writeFile(train, raw);
      const result = run("fit", String(width), train);
      assert.equal(result.status, 0, result.stderr);
      const model = JSON.parse(result.stdout);
      assert.equal(model.trainingSha256, createHash("sha256").update(raw).digest("hex"));
      assert.ok(model.matchingCount < previousCount);
      previousCount = model.matchingCount;
      if (model.status === "identified") {
        assert.deepEqual(model.model, {blockSize: 16, precision: width === 24 ? "exact" : "f32", body: "up", tail: "even"});
        assert.equal(model.nextProbe, null);
        await writeFile(fit, result.stdout);
        break;
      }
      assert.equal(model.model, null);
      assert.equal(model.status, "ambiguous");
      const samples = model.nextProbe.samples as number[];
      streams.push({samples, observed: observations(samples, width)});
    }
    const value = 8.5 * 2 ** (width - 16);
    const samples = Array(25001).fill(value);
    samples.splice(21, 3, 2 ** (width - 1) - 1, -(2 ** (width - 1)), -value);
    await writeFile(input, encode(samples, width / 8));
    for (const segment of [undefined, "23"]) {
      const output = join(root, `output-${segment ?? "whole"}`);
      const args = ["apply", String(width), fit, input, output, ...(segment ? [segment] : [])];
      const result = run(...args);
      assert.equal(result.status, 0, result.stderr);
      const expected = encode(observations(samples, width, segment ? 23 : samples.length), 2);
      assert.deepEqual(await readFile(output), expected);
      assert.notEqual(run(...args).status, 0);
      assert.deepEqual(await readFile(output), expected);
    }
    await writeFile(input, Buffer.alloc(0));
    assert.equal(run("apply", String(width), fit, input, join(root, "empty")).status, 0);
    assert.equal((await readFile(join(root, "empty"))).length, 0);
    await writeFile(input, Buffer.alloc(1));
    assert.notEqual(run("apply", String(width), fit, input, join(root, "partial")).status, 0);
    await assert.rejects(readFile(join(root, "partial")), {code: "ENOENT"});
  });
}

test("chooses a distinguishing probe for binary32 floor and nearest-down tails", async t => {
  const root = await mkdtemp(join(tmpdir(), "ta-stream-floor-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  const path = join(root, "training.json");
  const streams: {samples: number[], observed: number[]}[] = [];
  for (let attempt = 0; attempt < 16; attempt++) {
    await writeFile(path, JSON.stringify({schemaVersion: 1, streams}));
    const result = run("fit", "32", path);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    if (report.status === "identified") {
      assert.deepEqual(report.model, {blockSize: 64, precision: "f32", body: "up", tail: "floor"});
      return;
    }
    assert.equal(report.status, "ambiguous");
    assert.ok(report.nextProbe, "at least one surviving model predicts a different stream");
    const samples: number[] = report.nextProbe.samples;
    const body = samples.length - samples.length % 64;
    const observed = samples.map((s, i) => {
      const value = Math.fround(s) / 65536;
      return i < body ? Math.round(value) : Math.floor(value);
    });
    streams.push({samples, observed});
  }
  assert.fail("calibration did not identify the target");
});

test("contradictory and uninformative training never deliver an output", async t => {
  const root = await mkdtemp(join(tmpdir(), "ta-stream-reject-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  const packet = join(root, "packet"), fit = join(root, "fit"), output = join(root, "output");
  for (const [actual, status] of [[0, "ambiguous"], [9, "inconsistent"]] as const) {
    await writeFile(packet, JSON.stringify({schemaVersion: 1, streams: [{samples: [0], observed: [actual]}]}));
    const result = run("fit", "24", packet);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).status, status);
    await writeFile(fit, result.stdout);
    assert.equal(run("apply", "24", fit, packet, output).status, 2);
    await assert.rejects(readFile(output), {code: "ENOENT"});
  }
  for (const samples of [[], [8388608], [0.5]]) {
    await writeFile(packet, JSON.stringify({schemaVersion: 1, streams: [{samples, observed: [0]}]}));
    assert.equal(run("fit", "24", packet).status, 2);
  }
});

test("a wrong prior changes probe choice and cannot certify a new converter", async t => {
  const root = await mkdtemp(join(tmpdir(), "ta-stream-prior-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  const training = join(root, "training.json");
  const prior = join(root, "prior.json");
  const floor = {blockSize: 1, precision: "exact", body: "floor", tail: "floor"};
  const even = {blockSize: 1, precision: "exact", body: "even", tail: "even"};
  const packet = JSON.stringify({schemaVersion: 1, width: 24, models: [floor, even]});
  await writeFile(prior, packet);
  const streams: {samples: number[], observed: number[]}[] = [];
  let remaining = Infinity;
  for (let i = 0; i < 16; i++) {
    await writeFile(training, JSON.stringify({schemaVersion: 1, streams}));
    const normal = run("fit", "24", training);
    const warm = run("fit", "24", training, prior);
    assert.equal(warm.status, 0, warm.stderr);
    const baseline = JSON.parse(normal.stdout);
    const report = JSON.parse(warm.stdout);
    assert.equal(report.matchingCount, baseline.matchingCount);
    assert.equal(report.status, baseline.status);
    assert.ok(report.matchingCount < remaining);
    remaining = report.matchingCount;
    assert.equal(report.selection.priorSha256, createHash("sha256").update(packet).digest("hex"));
    const preferred = [floor, even].find(model => streams.every(({samples, observed}) =>
      samples.every((s, n) => {
        const x = s / 256, lo = Math.floor(x);
        return observed[n] === (model.body === "floor" ? lo :
          lo + Number(x - lo > 0.5 || (x - lo === 0.5 && lo % 2 !== 0)));
      })));
    assert.deepEqual(report.selection.preferredModel, preferred ?? null);
    if (i === 0) {
      // When the newest prior actually holds, the selected question should eliminate more alternatives.
      async function remainingForFloor(samples: number[]) {
        const path = join(root, "floor-observation.json");
        const observed = samples.map(s => Math.floor(s / 256));
        await writeFile(path, JSON.stringify({schemaVersion: 1, streams: [{samples, observed}]}));
        return JSON.parse(run("fit", "24", path).stdout).matchingCount;
      }
      assert.ok(await remainingForFloor(report.nextProbe.samples) < await remainingForFloor(baseline.nextProbe.samples));
    }
    if (report.status === "identified") {
      assert.deepEqual(report.model, {blockSize: 16, precision: "exact", body: "up", tail: "even"});
      return;
    }
    if (!preferred) assert.deepEqual(report.nextProbe, baseline.nextProbe);
    assert.equal(report.model, null);
    const samples = report.nextProbe.samples;
    streams.push({samples, observed: observations(samples, 24)});
  }
  assert.fail("did not recover the unlisted target");
});

test("validates every prior model before choosing a probe, including unused entries", async t => {
  const root = await mkdtemp(join(tmpdir(), "ta-stream-prior-invalid-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  const training = join(root, "training.json"), prior = join(root, "prior.json");
  await writeFile(training, '{"schemaVersion":1,"streams":[]}');
  const model = {blockSize: 1, precision: "exact", body: "zero", tail: "zero"};
  for (const malformed of [null, {schemaVersion: 1, width: 32, models: []}, {schemaVersion: 1, width: 24, models: {}},
    ...[null, {...model, tail: "even"}, {...model, precision: "f32"}, {...model, blockSize: "1"}, {...model, extra: 1}]
      .map(invalid => ({schemaVersion: 1, width: 24, models: [model, invalid]}))]) {
    await writeFile(prior, JSON.stringify(malformed));
    assert.equal(run("fit", "24", training, prior).status, 2);
  }
  await writeFile(prior, JSON.stringify({schemaVersion: 1, width: 24, models: []}));
  const result = run("fit", "24", training, prior);
  assert.equal(result.status, 0, result.stderr);
  const {selection, ...rest} = JSON.parse(result.stdout);
  assert.equal(selection.preferredModel, null);
  assert.deepEqual(rest, JSON.parse(run("fit", "24", training).stdout));
});
