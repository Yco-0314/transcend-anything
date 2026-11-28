import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const program = fileURLToPath(new URL("../examples/pcm-challenge.mjs", import.meta.url));
const run = (...args: string[]) => spawnSync(process.execPath, [program, ...args], { encoding: "utf8" });
const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
type Probe = { id: string; samples: number[] };

function referenceAnswers(width: number, probes: Probe[]) {
  const step = 2 ** (width - 16);
  return probes.map(({ id, samples }) => {
    const bodyEnd = samples.length - samples.length % 16;
    const observed = samples.map((x, i) => {
      const value = (width === 32 ? Math.fround(x) : x) / step;
      const low = Math.floor(value);
      const tailEven = i >= bodyEnd && value - low === 0.5 && low % 2 === 0;
      return Math.max(-32768, Math.min(32767, tailEven ? low : Math.round(value)));
    });
    return { id, observed };
  });
}

test("linked PCM entry points plan, check and deliver without spawning child processes", t => {
  const root = mkdtempSync(join(tmpdir(), "ta-pcm-linked-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const challenge = join(root, "check-pcm.mjs");
  const stream = join(root, "convert-pcm.mjs");
  symlinkSync(program, challenge);
  symlinkSync(fileURLToPath(new URL("../examples/pcm-stream.mjs", import.meta.url)), stream);
  function restricted(entry: string, ...args: string[]) {
    const result = spawnSync(process.execPath, ["--permission", "--allow-fs-read=*", "--allow-fs-write=*", entry, ...args],
      { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  const fit = fileURLToPath(new URL("../studies/pcm-stream-fit/calibration/fit24.json", import.meta.url));
  const plan = JSON.parse(restricted(challenge, "plan", "24", fit));
  const receipt = join(root, "observations.json");
  writeFileSync(receipt, JSON.stringify({ schemaVersion: 1, planSha256: plan.planSha256,
    observations: referenceAnswers(24, plan.probes) }));
  assert.equal(JSON.parse(restricted(challenge, "check", "24", fit, receipt)).correctFrames, 244);
  const input = join(root, "input.raw");
  writeFileSync(input, Buffer.from([0, 1, 0]));
  const raw = join(root, "raw.s16le"), checked = join(root, "checked.s16le");
  restricted(stream, "apply", "24", fit, input, raw);
  assert.equal(JSON.parse(restricted(challenge, "deliver", "24", fit, receipt, input, checked)).delivery, "written");
  assert.deepEqual(readFileSync(raw), Buffer.from([1, 0]));
  assert.deepEqual(readFileSync(checked), readFileSync(raw));
});

for (const width of [24, 32]) {
  test(`checks full-scale ${width}-bit packets and identifies the first conflicting frame`, t => {
    const root = mkdtempSync(join(tmpdir(), "ta-challenge-test-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const fit = fileURLToPath(new URL(`../studies/pcm-stream-fit/calibration/fit${width}.json`, import.meta.url));
    const receipt = join(root, "answers.json");
    const plan = run("plan", String(width), fit);
    assert.equal(plan.status, 0, plan.stderr);
    const { planSha256, ...body } = JSON.parse(plan.stdout);
    assert.equal(planSha256, sha(JSON.stringify(body)));
    assert.equal(body.fitSha256, sha(readFileSync(fit)));
    const probes: Probe[] = body.probes;
    assert.deepEqual(probes.map(p => p.samples.length), [1, 15, 16, 17, 32, 33, 65, 65]);
    assert.ok(probes.slice(0, 7).every(p => p.samples.every(x => x === 2 ** (width - 1) - 1)));
    const step = 2 ** (width - 16);
    for (const x of [-(2 ** (width - 1)), step / 2, -step / 2, 2 ** (width - 1) - 2]) {
      assert.ok(probes[7].samples.includes(x));
    }
    const answers = referenceAnswers(width, probes);
    function check(observations: typeof answers) {
      writeFileSync(receipt, JSON.stringify({ schemaVersion: 1, planSha256, observations }));
      const res = run("check", String(width), fit, receipt);
      assert.equal(res.status, 0, res.stderr);
      return JSON.parse(res.stdout);
    }
    const complete = check(answers.toReversed());
    assert.equal(complete.status, "agrees-on-challenge");
    assert.equal(complete.correctFrames, 244);
    assert.equal(complete.missing, 0);
    assert.equal(complete.firstMismatch, null);
    assert.equal(check(answers.slice(0, 1)).status, "incomplete");
    answers[2].observed[8] = -32768;
    const partial = check([answers[2]]);
    assert.equal(partial.status, "refuted");
    assert.equal(partial.missing, 7);
    assert.equal(partial.correctFrames, 15);
    assert.equal(partial.incorrectFrames, 1);
    assert.deepEqual(partial.firstMismatch, { id: "max-16", frame: 8, input: 2 ** (width - 1) - 1,
      predicted: 32767, observed: -32768 });
  });
}

test("rejects substituted fits, malformed answers, duplicate IDs and forged probe names", t => {
  const root = mkdtempSync(join(tmpdir(), "ta-challenge-reject-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fit = join(root, "fit");
  const receipt = join(root, "answers");
  const original = readFileSync(new URL("../studies/pcm-stream-fit/calibration/fit24.json", import.meta.url));
  writeFileSync(fit, original);
  const { planSha256 } = JSON.parse(run("plan", "24", fit).stdout);
  const answer = { id: "max-1", observed: [32767] };
  for (const observations of [[answer, answer], [{ ...answer, id: "inserted" }],
    [{ ...answer, observed: [-32769] }], [{ ...answer, observed: [] }]]) {
    writeFileSync(receipt, JSON.stringify({ schemaVersion: 1, planSha256, observations }));
    assert.equal(run("check", "24", fit, receipt).status, 2);
  }
  writeFileSync(receipt, JSON.stringify({ schemaVersion: 1, planSha256, observations: [answer] }));
  writeFileSync(fit, Buffer.concat([original, Buffer.from("\n")]));
  assert.equal(run("check", "24", fit, receipt).status, 2);
  const forged = JSON.parse(original.toString());
  forged.model.blockSize = 3;
  writeFileSync(fit, JSON.stringify(forged));
  assert.equal(run("plan", "24", fit).status, 2);
  assert.equal(run("plan", "32", fit).status, 2);
});

test("gates file publication on the bound challenge and preserves packet boundaries", t => {
  const root = mkdtempSync(join(tmpdir(), "ta-challenge-deliver-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fit = fileURLToPath(new URL("../studies/pcm-stream-fit/calibration/fit24.json", import.meta.url));
  const { planSha256, probes } = JSON.parse(run("plan", "24", fit).stdout);
  const answers = referenceAnswers(24, probes);
  const receipt = join(root, "observations.json");
  const input = join(root, "input.raw");
  const output = join(root, "output.raw");
  const raw = Buffer.alloc(17 * 3);
  for (let i = 0; i < 17; i++) raw.writeIntLE(128, i * 3, 3);
  writeFileSync(input, raw);
  function submit(observations: typeof answers, ...packetSize: string[]) {
    writeFileSync(receipt, JSON.stringify({ schemaVersion: 1, planSha256, observations }));
    return run("deliver", "24", fit, receipt, input, output, ...packetSize);
  }

  const blockedCases: [string, typeof answers][] = [
    ["incomplete", answers.slice(1)], ["refuted", [{ id: "max-1", observed: [-32768] }]],
  ];
  for (const [verdict, observed] of blockedCases) {
    const blocked = submit(observed);
    assert.equal(blocked.status, 1, blocked.stderr);
    assert.deepEqual(JSON.parse(blocked.stdout), { ...JSON.parse(run("check", "24", fit, receipt).stdout), delivery: "withheld" });
    assert.equal(JSON.parse(blocked.stdout).status, verdict);
    assert.equal(existsSync(output), false);
  }
  assert.equal(submit(answers, "0").status, 2);
  assert.equal(existsSync(output), false);
  writeFileSync(receipt, JSON.stringify({ schemaVersion: 1, planSha256: "0".repeat(64), observations: answers }));
  assert.equal(run("deliver", "24", fit, receipt, input, output).status, 2);
  assert.equal(existsSync(output), false);
  const whole = submit(answers);
  assert.equal(whole.status, 0, whole.stderr);
  assert.deepEqual(JSON.parse(whole.stdout), { ...JSON.parse(run("check", "24", fit, receipt).stdout), delivery: "written" });
  const expected = Buffer.alloc(34);
  for (let i = 0; i < 16; i++) expected.writeInt16LE(1, i * 2);
  assert.deepEqual(readFileSync(output), expected);
  assert.equal(submit(answers, "8").status, 2);
  assert.deepEqual(readFileSync(output), expected);
  rmSync(output);
  const packet = submit(answers, "8");
  assert.equal(packet.status, 0, packet.stderr);
  assert.deepEqual(readFileSync(output), Buffer.alloc(34));
  rmSync(output);
  writeFileSync(input, Buffer.alloc(4));
  assert.equal(submit(answers).status, 2);
  assert.equal(existsSync(output), false);
  rmSync(input);
  assert.equal(submit(answers).status, 2);
  assert.equal(existsSync(output), false);
});
