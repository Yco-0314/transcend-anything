import { createHash } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { link, lstat, mkdtemp, open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";

const rules = ["floor", "zero", "even", "away", "up", "down"];
const maxFrames = 65536;
const usage = [
  "Usage: node examples/pcm-narrow.mjs catalog 24|32",
  "       node examples/pcm-narrow.mjs convert 24|32 floor|zero|even|away|up|down INPUT.raw NEW_OUTPUT.raw",
  "       node examples/pcm-narrow.mjs repeat 24|32 SIGNED_SAMPLE FRAMES > INPUT.raw",
  "       node examples/pcm-narrow.mjs check-repeat 24|32 INPUT.raw OBSERVED.s16le",
  "Repeat probes accept 1..65536 mono frames. check-repeat reports zero-based positions.",
  "Exit 1 means identical inputs had different outputs. Exit 0 means constant on this probe.",
  "Raw signed little-endian PCM input, raw signed 16-bit little-endian output.",
].join("\n");

function narrow(sample, step, rule) {
  const value = sample / step;
  if (rule === "floor") return Math.floor(value);
  if (rule === "zero") return Math.trunc(value);
  const low = Math.floor(value);
  const fraction = value - low;
  let high = fraction > 0.5;
  if (fraction === 0.5) {
    high = rule === "up" || (rule === "away" && sample > 0) || (rule === "even" && low % 2 !== 0);
  }
  return Math.min(32767, low + Number(high));
}

function label(sample, bits) {
  const word = sample < 0 ? sample + 2 ** bits : sample;
  return "d" + word;
}

function catalog(bits) {
  const step = 2 ** (bits - 16);
  const limit = 2 ** (bits - 1);
  const samples = new Set([-limit, -limit + 1, limit - 1]);
  for (const quotient of [-303, -302, 302, 303]) {
    for (const offset of [-1, 0, 1]) {
      samples.add(quotient * step + step / 2 + offset);
    }
  }
  const probes = Array.from(samples, sample => ({
    id: label(sample, bits), cost: 1,
    outcomes: rules.map(rule => label(narrow(sample, step, rule), 16)),
  }));
  return { schemaVersion: 1, family: "signed-pcm-narrow-16", candidates: rules, probes };
}

async function convert(bits, rule, input, destination) {
  // link() below enforces no-clobber even if two writers race after this check.
  const existing = await lstat(destination).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (existing) throw new Error("Output already exists: " + destination);
  const bytes = bits / 8;
  const step = 2 ** (bits - 16);
  const staging = await mkdtemp(join(dirname(destination), ".pcm-narrow-"));
  const temporary = join(staging, "output");
  async function* frames(chunks) {
    let tail = Buffer.alloc(0);
    for await (const chunk of chunks) {
      const data = tail.length ? Buffer.concat([tail, chunk]) : chunk;
      const count = Math.floor(data.length / bytes);
      const output = Buffer.allocUnsafe(count * 2);
      for (let frame = 0; frame < count; frame++) {
        const sample = data.readIntLE(frame * bytes, bytes);
        output.writeInt16LE(narrow(sample, step, rule), frame * 2);
      }
      tail = data.subarray(count * bytes);
      yield output;
    }
    if (tail.length) throw new Error("Input ends with an incomplete PCM sample.");
  }
  try {
    await pipeline(createReadStream(input), frames, createWriteStream(temporary, {flags:"wx", mode:0o600}));
    await link(temporary, destination);
  } finally {
    await rm(staging, { recursive:true, force:true });
  }
}

function repeatedSample(bits, sampleText, frameText) {
  const limit = 2 ** (bits - 1);
  const sample = Number(sampleText);
  const frames = Number(frameText);
  if (!/^[+-]?[0-9]+$/u.test(sampleText) || !Number.isSafeInteger(sample) || sample < -limit || sample >= limit) {
    throw new Error("Sample must be a signed " + bits + "-bit decimal integer.");
  }
  if (!/^[0-9]+$/u.test(frameText) || !Number.isSafeInteger(frames) || frames < 1 || frames > maxFrames) {
    throw new Error("Frame count must be a decimal integer from 1 to " + maxFrames + ".");
  }
  const word = Buffer.alloc(bits / 8);
  word.writeIntLE(sample, 0, word.length);
  return Buffer.alloc(frames * word.length, word);
}

async function readFrames(path, bytes, expectedFrames) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error("Expected a regular raw PCM file: " + path);
    const size = info.size;
    if (size < bytes || size > bytes * maxFrames || size % bytes !== 0) {
      throw new Error("Raw PCM file must contain 1.." + maxFrames + " complete samples: " + path);
    }
    if (expectedFrames !== undefined && size !== expectedFrames * bytes) {
      throw new Error("Input and observed output must have the same frame count.");
    }
    // Read one byte past the measured length, bounding allocation even if the file grows.
    const buffer = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const {bytesRead} = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== size) throw new Error("Raw PCM length changed while reading: " + path);
    return buffer.subarray(0, size);
  } finally {
    await file.close();
  }
}

async function checkRepeat(width, inputPath, outputPath) {
  const bytes = width / 8;
  const input = await readFrames(inputPath, bytes);
  const frames = input.length / bytes;
  const output = await readFrames(outputPath, 2, frames);
  const signedInput = input.readIntLE(0, bytes);
  const firstOutput = {frame:0, value:output.readInt16LE(0)};
  let firstDifferentOutput = null;
  for (let frame = 1; frame < frames; frame++) {
    if (input.readIntLE(frame * bytes, bytes) !== signedInput) {
      throw new Error("Expected one repeated input sample. It changed at frame " + frame + ".");
    }
    const value = output.readInt16LE(frame * 2);
    if (!firstDifferentOutput && value !== firstOutput.value) firstDifferentOutput = {frame, value};
  }
  const sha = data => createHash("sha256").update(data).digest("hex");
  return {schemaVersion:1, status:firstDifferentOutput ? "context-dependent" : "constant-on-probe",
    width, frames, signedInput, inputSha256:sha(input), outputSha256:sha(output), firstOutput, firstDifferentOutput};
}

async function main(args) {
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
    return;
  }
  const [command, width, rule, input, destination] = args;
  if (width !== "24" && width !== "32") throw new Error(usage);
  if (command === "catalog" && args.length === 2) {
    console.log(JSON.stringify(catalog(Number(width))));
  } else if (command === "repeat" && args.length === 4) {
    process.stdout.write(repeatedSample(Number(width), args[2], args[3]));
  } else if (command === "check-repeat" && args.length === 4) {
    const report = await checkRepeat(Number(width), args[2], args[3]);
    console.log(JSON.stringify(report));
    if (report.firstDifferentOutput) process.exitCode = 1;
  } else if (command === "convert" && args.length === 5 && rules.includes(rule)) {
    await convert(Number(width), rule, input, destination);
  } else {
    throw new Error(usage);
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 2;
});
