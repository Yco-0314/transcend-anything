import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "./pcm-stream.mjs";

const source = existsSync(new URL("../src/local-archive.ts", import.meta.url));
const modulePath = name => source ? `../src/${name}.ts` : `../dist/${name}.js`;
const { readBounded } = await import(modulePath("local-archive"));
const { parseExactIntegerJson } = await import(modulePath("exact-integer-json"));
const { fields } = await import(modulePath("method-input"));
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const decoder = new TextDecoder("utf-8", { fatal: true });
const digestPattern = /^[0-9a-f]{64}$/u;

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function makePlan(width, fitSha256) {
  const min = -(2 ** (width - 1));
  const max = -min - 1;
  const step = 2 ** (width - 16);
  const half = step / 2;
  const saturation = 32767 * step + half;
  const values = [min, max, max - 1, -half, half, min + 1, max - 63, max - 64,
    max - 65, 0, saturation - 1, saturation, saturation + 1, -half - 1, half + 1, max];
  const probes = [1, 15, 16, 17, 32, 33, 65].map(length => ({ id: `max-${length}`, samples: Array(length).fill(max) }));
  // Rotate successive blocks so the short final block receives an endpoint too.
  const mixed = Array.from({ length: 65 }, (_, i) => values[(i + Math.floor(i / 16)) % values.length]);
  mixed[64] = max;
  probes.push({ id: "mixed-65", samples: mixed });
  const body = { schemaVersion: 1, width, fitSha256, probes };
  return { ...body, planSha256: sha(JSON.stringify(body)) };
}

function getAnswers(receipt, plan) {
  fields(receipt, ["schemaVersion", "planSha256", "observations"]);
  check(receipt.schemaVersion === 1 && receipt.planSha256 === plan.planSha256, "Observations belong to a different plan.");
  check(Array.isArray(receipt.observations) && receipt.observations.length <= plan.probes.length,
    "Expected at most one observation per challenge.");
  const answers = new Map();
  for (const item of receipt.observations) {
    fields(item, ["id", "observed"]);
    const probe = plan.probes.find(p => p.id === item.id);
    check(probe && !answers.has(item.id), "Unknown or duplicate challenge identifier.");
    check(Array.isArray(item.observed) && item.observed.length === probe.samples.length &&
      item.observed.every(x => Number.isInteger(x) && x >= -32768 && x <= 32767),
    "Expected one signed 16-bit output for each requested sample.");
    answers.set(item.id, item.observed);
  }
  return answers;
}

async function predict(directory, width, probe, packetSize) {
  const stride = width / 8;
  const bytes = Buffer.alloc(probe.samples.length * stride);
  probe.samples.forEach((x, i) => bytes.writeIntLE(x, i * stride, stride));
  const input = join(directory, "samples.raw");
  const output = join(directory, probe.id + ".s16le");
  await writeFile(input, bytes);
  await apply(width, join(directory, "fit.json"), input, output, packetSize);
  const raw = await readFile(output);
  check(raw.length === probe.samples.length * 2, "Unexpected delivery length.");
  return probe.samples.map((_, i) => raw.readInt16LE(i * 2));
}

async function report(plan, answers, directory) {
  const probes = [];
  let firstMismatch = null, correctFrames = 0, incorrectFrames = 0;
  for (const probe of plan.probes) {
    const observed = answers.get(probe.id);
    const score = { id: probe.id, frames: probe.samples.length, observed: Boolean(observed),
      correctFrames: 0, incorrectFrames: 0, firstMismatch: null };
    if (observed) {
      const expected = await predict(directory, plan.width, probe);
      for (const [i, value] of observed.entries()) {
        if (value === expected[i]) score.correctFrames++;
        else {
          score.incorrectFrames++;
          score.firstMismatch ??= { id: probe.id, frame: i, input: probe.samples[i], predicted: expected[i], observed: value };
        }
      }
      firstMismatch ??= score.firstMismatch;
    }
    probes.push(score);
    correctFrames += score.correctFrames;
    incorrectFrames += score.incorrectFrames;
  }
  const missing = probes.length - answers.size;
  const status = firstMismatch ? "refuted" : missing ? "incomplete" : "agrees-on-challenge";
  return { schemaVersion: 1, width: plan.width, fitSha256: plan.fitSha256, planSha256: plan.planSha256,
    status, registered: probes.length, observed: answers.size, missing, correctFrames, incorrectFrames, firstMismatch, probes };
}

async function main(args) {
  const [command, bits, fitPath, receiptPath, input, output, packetSize] = args;
  check(["24", "32"].includes(bits) && ((command === "plan" && args.length === 3) ||
    (command === "check" && args.length === 4) || (command === "deliver" && (args.length === 6 || args.length === 7))),
    "Usage: pcm-challenge.mjs plan WIDTH FIT.json | check WIDTH FIT.json OBSERVATIONS.json | deliver WIDTH FIT.json OBSERVATIONS.json INPUT.raw NEW_OUTPUT.raw [PACKET_SAMPLES]");
  const width = Number(bits);
  const raw = await readBounded(fitPath, 64 * 1024);
  const fit = parseExactIntegerJson(decoder.decode(raw), "PCM fit");
  fields(fit, ["schemaVersion", "width", "status", "model", "candidateCount", "matchingCount", "nextProbe",
    "trainingSha256", "streamCount", "frameCount"], ["selection"]);
  fields(fit.model, ["blockSize", "precision", "body", "tail"]);
  check(fit.schemaVersion === 1 && fit.width === width && fit.status === "identified" &&
    fit.matchingCount === 1 && fit.nextProbe === null && typeof fit.trainingSha256 === "string" &&
    digestPattern.test(fit.trainingSha256) && fit.streamCount > 0 && fit.streamCount <= 128 &&
    fit.frameCount >= fit.streamCount && fit.frameCount <= 65536 &&
    Number.isInteger(fit.streamCount) && Number.isInteger(fit.frameCount), "Expected an identified fit for this input width.");
  if (Object.hasOwn(fit, "selection")) {
    fields(fit.selection, ["priorSha256", "preferredModel"]);
    check(typeof fit.selection.priorSha256 === "string" && digestPattern.test(fit.selection.priorSha256),
      "Invalid prior digest.");
    const preferred = fit.selection.preferredModel;
    if (preferred !== null) {
      fields(preferred, Object.keys(fit.model));
      check(Object.keys(fit.model).every(key => preferred[key] === fit.model[key]), "Incompatible preferred model.");
    }
  }
  const plan = makePlan(width, sha(raw));
  const directory = await mkdtemp(join(tmpdir(), "ta-pcm-challenge-"));
  try {
    // Validate with the same converter used for delivery. Copy the exact hashed
    // fit bytes so a replacement at the supplied path cannot change predictions.
    await writeFile(join(directory, "fit.json"), raw);
    await predict(directory, width, { id: "validate", samples: [0] }, packetSize);
    if (command === "plan") return plan;
    const bytes = await readBounded(receiptPath, 64 * 1024);
    const receipt = parseExactIntegerJson(decoder.decode(bytes), "PCM observations");
    const result = await report(plan, getAnswers(receipt, plan), directory);
    if (command === "check") return result;
    if (result.status !== "agrees-on-challenge") return { ...result, delivery: "withheld" };
    await apply(width, join(directory, "fit.json"), input, output, packetSize);
    return { ...result, delivery: "written" };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

try {
  const result = await main(process.argv.slice(2));
  console.log(JSON.stringify(result));
  if (result.delivery === "withheld") process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
