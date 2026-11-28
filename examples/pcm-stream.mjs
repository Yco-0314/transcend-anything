import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdtemp, open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

const blocks = [1, 2, 4, 8, 16, 32, 64];
const rules = ["floor", "zero", "even", "away", "up", "down"];
const maxStreams = 128;
const maxFrames = 65536;
const maxJsonBytes = 2 * 1024 * 1024;
const usage = [
  "Usage: node examples/pcm-stream.mjs fit 24|32 TRAINING.json [PRIOR.json]",
  "       node examples/pcm-stream.mjs apply 24|32 FIT.json INPUT.raw NEW_OUTPUT.raw [PACKET_FRAMES]",
  "Each training stream and each packet is an independent mono segment. Default: one segment per file.",
  "Training limits: 128 streams, 65536 total frames, 2 MiB of JSON.",
  "Optional prior: schemaVersion 1, width, and an ordered models array, most recently verified first.",
].join("\n");

function narrow(sample, step, precision, rule) {
  const value = (precision === "f32" ? Math.fround(sample) : sample) / step;
  let rounded;
  if (rule === "floor") rounded = Math.floor(value);
  else if (rule === "zero") rounded = Math.trunc(value);
  else {
    const low = Math.floor(value);
    const fraction = value - low;
    const tieUp = rule === "up" || (rule === "away" && value > 0) || (rule === "even" && low % 2 !== 0);
    rounded = low + Number(fraction > 0.5 || (fraction === 0.5 && tieUp));
  }
  return Math.min(32767, Math.max(-32768, rounded));
}

function candidates(width) {
  const models = [];
  for (const precision of width === 24 ? ["exact"] : ["exact", "f32"]) {
    for (const blockSize of blocks) {
      for (const body of rules) {
        for (const tail of rules) {
          // Scalar rules have one representation. A one-frame block never has a tail.
          if ((blockSize === 1) === (body === tail)) models.push({blockSize, precision, body, tail});
        }
      }
    }
  }
  return models;
}

function matches(stream, model, step) {
  const boundary = stream.samples.length - stream.samples.length % model.blockSize;
  return stream.samples.every((sample, i) => {
    const rule = i < boundary ? model.body : model.tail;
    return narrow(sample, step, model.precision, rule) === stream.observed[i];
  });
}

function nextProbe(width, models, preferred) {
  const step = 2 ** (width - 16);
  const values = [];
  // Either sign and parity at high magnitude, around integer and half-step boundaries.
  // Quarter steps remain distinct after binary32 conversion of high 32-bit words.
  for (const offset of [step / 2, -1, step / 2 + 1, 1, step / 2 - 1, step / 4, 3 * step / 4]) {
    for (const q of [30000, -30001, -30000, 30001]) values.push(q * step + offset);
  }
  let best;
  let worst = models.length;
  let bestPrimary = models.length;
  const precisions = new Set(models.map(m => m.precision));
  function score(samples) {
    if (worst === 1 && samples.length >= best.length) return;
    // Encode each predicted s16 as one code unit, preserving exact sequence equality.
    const outcomes = new Map();
    for (const precision of precisions) {
      for (const rule of rules) {
        const chars = samples.map(x => narrow(x, step, precision, rule) + 32768);
        outcomes.set(precision + rule, String.fromCharCode(...chars));
      }
    }
    const groups = new Map();
    let largest = 0;
    let preferredPrediction;
    for (const model of models) {
      const {precision, blockSize, body, tail} = model;
      const split = samples.length - samples.length % blockSize;
      const prediction = outcomes.get(precision + body).slice(0, split) + outcomes.get(precision + tail).slice(split);
      if (model === preferred) preferredPrediction = prediction;
      const count = (groups.get(prediction) ?? 0) + 1;
      if ((!preferred || bestPrimary === 1) && count > worst) return;
      groups.set(prediction, count);
      largest = Math.max(largest, count);
    }
    // Minimize ambiguity if the prior predicts correctly, then worst-case ambiguity, then cost.
    const primary = preferred ? groups.get(preferredPrediction) : largest;
    if (primary < bestPrimary || (primary === bestPrimary &&
        (largest < worst || (largest === worst && best && samples.length < best.length)))) {
      bestPrimary = primary;
      worst = largest;
      best = samples;
    }
  }
  // A constant input at a block length distinguishes boundaries. Mixed inputs can
  // distinguish both rounding rules and precision with one observation.
  for (const length of [1, 2, 3, 4, 7, 8, 9, 15, 16, 17, 31, 32, 33, 63, 64, 65, 127, 129]) {
    for (let start = 0; start < values.length; start++) {
      score(Array(length).fill(values[start]));
      score(Array.from({length}, (_, i) => values[(start + i * 7) % values.length]));
    }
  }
  return best ? {samples: best} : null;
}

async function readJson(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxJsonBytes) throw new Error("Expected a regular JSON file of at most 2 MiB.");
    const bytes = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const {bytesRead} = await file.read(bytes, size, bytes.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size !== stat.size) throw new Error("JSON file changed during read.");
    const raw = bytes.subarray(0, size);
    return {raw, data: JSON.parse(raw.toString("utf8"))};
  } finally {
    await file.close();
  }
}

function signed(value, limit) {
  return Number.isInteger(value) && value >= -limit && value < limit;
}

async function readSelection(path, width, models, matching) {
  const {raw, data} = await readJson(path);
  if (data?.schemaVersion !== 1 || data.width !== width || !Array.isArray(data.models) ||
      Object.keys(data).length !== 3) throw new Error("Expected a version 1 model prior for this width.");
  // Lookups return the same objects used in matching and probe scoring.
  const key = m => JSON.stringify([m.blockSize, m.precision, m.body, m.tail]);
  const catalog = new Map(models.map(m => [key(m), m]));
  const remaining = new Set(matching);
  let preferredModel = null;
  for (const entry of data.models) {
    const canonical = entry && Object.keys(entry).length === 4 && catalog.get(key(entry));
    if (!canonical) throw new Error("Expected a canonical model in the prior.");
    if (!preferredModel && remaining.has(canonical)) preferredModel = canonical;
  }
  return {priorSha256: createHash("sha256").update(raw).digest("hex"), preferredModel};
}

async function fit(width, path, priorPath) {
  const {raw, data} = await readJson(path);
  if (data?.schemaVersion !== 1 || !Array.isArray(data.streams) || data.streams.length > maxStreams) {
    throw new Error("Expected schemaVersion 1 and at most 128 streams.");
  }
  let frameCount = 0;
  for (const stream of data.streams) {
    if (!Array.isArray(stream?.samples) || !Array.isArray(stream.observed) || !stream.samples.length ||
        stream.samples.length !== stream.observed.length) throw new Error("Expected equal nonempty samples and observed arrays.");
    frameCount += stream.samples.length;
    if (frameCount > maxFrames || !stream.samples.every(x => signed(x, 2 ** (width - 1))) ||
        !stream.observed.every(x => signed(x, 32768))) throw new Error("Frame count or signed sample exceeds range.");
  }
  const models = candidates(width);
  const matching = models.filter(m => data.streams.every(s => matches(s, m, 2 ** (width - 16))));
  const status = matching.length === 1 ? "identified" : matching.length === 0 ? "inconsistent" : "ambiguous";
  const selection = priorPath === undefined ? null : await readSelection(priorPath, width, models, matching);
  const probe = status === "ambiguous" ? nextProbe(width, matching, selection?.preferredModel) : null;
  return {
    schemaVersion: 1, width, status, model: status === "identified" ? matching[0] : null,
    candidateCount: models.length, matchingCount: matching.length, nextProbe: probe,
    trainingSha256: createHash("sha256").update(raw).digest("hex"),
    streamCount: data.streams.length, frameCount,
    ...(selection && {selection}),
  };
}

export async function apply(width, fitPath, input, destination, packetSize) {
  const {data} = await readJson(fitPath);
  const models = candidates(width);
  if (data?.schemaVersion !== 1 || data.width !== width || data.status !== "identified" ||
      data.matchingCount !== 1 || data.candidateCount !== models.length ||
      !models.some(m => Object.keys(m).every(k => m[k] === data.model?.[k]))) {
    throw new Error("Expected a uniquely identified fit report for this width.");
  }
  if (packetSize !== undefined && (!/^[0-9]+$/u.test(packetSize) || !Number.isSafeInteger(Number(packetSize)) || Number(packetSize) < 1)) {
    throw new Error("PACKET_FRAMES must be a positive safe decimal integer.");
  }
  const existing = await lstat(destination).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (existing) throw new Error("Output already exists: " + destination);
  const src = await open(input, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await src.stat();
    const bytes = width / 8;
    if (!stat.isFile() || !Number.isSafeInteger(stat.size) || stat.size % bytes) {
      throw new Error("Expected a regular PCM file with whole frames.");
    }
    const frames = stat.size / bytes;
    const segmentSize = packetSize === undefined ? Math.max(1, frames) : Number(packetSize);
    const staging = await mkdtemp(join(dirname(destination), ".pcm-stream-"));
    try {
      const temporary = join(staging, "output");
      const out = await open(temporary, "wx", 0o600);
      try {
        const chunkFrames = 8192;
        const raw = Buffer.allocUnsafe(chunkFrames * bytes);
        const converted = Buffer.allocUnsafe(chunkFrames * 2);
        const {blockSize, body, tail, precision} = data.model;
        const step = 2 ** (width - 16);
        for (let frame = 0; frame < frames; frame += chunkFrames) {
          const count = Math.min(frames - frame, chunkFrames);
          let received = 0;
          while (received < count * bytes) {
            const {bytesRead} = await src.read(raw, received, count * bytes - received, frame * bytes + received);
            if (!bytesRead) throw new Error("Input shortened during conversion.");
            received += bytesRead;
          }
          for (let i = 0; i < count; i++) {
            const absolute = frame + i;
            const offset = absolute % segmentSize;
            const length = Math.min(segmentSize, frames - (absolute - offset));
            const rule = offset < length - length % blockSize ? body : tail;
            converted.writeInt16LE(narrow(raw.readIntLE(i * bytes, bytes), step, precision, rule), i * 2);
          }
          await out.writeFile(converted.subarray(0, count * 2));
        }
        const current = await src.stat();
        if (current.size !== stat.size || current.mtimeMs !== stat.mtimeMs) throw new Error("Input changed during conversion.");
      } finally {
        await out.close();
      }
      // Atomic publish with no replacement even if another writer appeared during conversion.
      await link(temporary, destination);
    } finally {
      await rm(staging, {recursive: true, force: true});
    }
  } finally {
    await src.close();
  }
}

if (import.meta.main) {
  try {
    const [command, bits, ...args] = process.argv.slice(2);
    if (bits !== "24" && bits !== "32") throw new Error(usage);
    if (command === "fit" && (args.length === 1 || args.length === 2)) console.log(JSON.stringify(await fit(Number(bits), ...args)));
    else if (command === "apply" && (args.length === 3 || args.length === 4)) await apply(Number(bits), ...args);
    else throw new Error(usage);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
