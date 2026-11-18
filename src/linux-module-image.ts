import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { constants, createGunzip, createZstdDecompress } from "node:zlib";
import { observeElf } from "./artifact-elf.ts";
import { partial } from "./artifact-format.ts";

const signatures = {
  gzip: Buffer.from([0x1f, 0x8b]),
  xz: Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]),
  zstd: Buffer.from([0x28, 0xb5, 0x2f, 0xfd]),
};

const skippableMagic = (value: number) => value >= 0x184d2a50 && value <= 0x184d2a5f;

// RFC 8878, section 3.1. Node may consume a partial *next* frame header
// without reporting a truncated stream. Check frame boundaries before decoding.
// https://www.rfc-editor.org/rfc/rfc8878.html#section-3.1
function completeZstdFrames(bytes: Buffer) {
  let at = 0;
  let frames = 0, blocks = 0;
  while (at < bytes.length) {
    if (++frames > 65_536 || at + 4 > bytes.length) return false;
    const magic = bytes.readUInt32LE(at);
    at += 4;
    if (skippableMagic(magic)) {
      if (at + 4 > bytes.length) return false;
      at += 4 + bytes.readUInt32LE(at);
      continue;
    }
    if (magic !== 0xfd2fb528 || at >= bytes.length) return false;
    const descriptor = bytes[at++];
    const singleSegment = Boolean(descriptor & 32);
    const sizeBytes = [Number(singleSegment), 2, 4, 8][descriptor >>> 6];
    at += Number(!singleSegment) + [0, 1, 2, 4][descriptor & 3] + sizeBytes;
    let last = false;
    while (!last) {
      if (++blocks > 262_144 || at + 3 > bytes.length) return false;
      const header = bytes.readUIntLE(at, 3);
      last = Boolean(header & 1);
      const blockType = (header >>> 1) & 3;
      if (blockType === 3) return false;
      at += 3 + (blockType === 1 ? 1 : header >>> 3);
    }
    if (descriptor & 4) at += 4;
  }
  return at === bytes.length;
}

// The optional XZ reader only receives file bytes on stdin. Ignore XZ_DEFAULTS
// and XZ_OPT so the host cannot silently change integrity or resource checks.
function readXz(bytes: Buffer, limit: number, signal?: AbortSignal) {
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile("xz", ["--decompress", "--stdout", "--format=xz", "--threads=1", "--memlimit-decompress=96MiB"], {
      encoding: "buffer", maxBuffer: limit, timeout: 10_000, killSignal: "SIGKILL", signal,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LC_ALL: "C" }, windowsHide: true,
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE" && error.code !== "ECONNRESET") reject(error);
    });
    child.stdin.end(bytes);
  });
}

async function readCompressed(bytes: Buffer, format: "gzip" | "zstd", limit: number, signal?: AbortSignal) {
  if (format === "zstd" && !completeZstdFrames(bytes)) throw new Error("Incomplete Zstandard framing.");
  const decoder = format === "gzip" ? createGunzip() : createZstdDecompress({ params: {
    [constants.ZSTD_d_windowLogMax]: 26,
  } });
  const chunks: Buffer[] = [];
  let length = 0;
  await pipeline(Readable.from([bytes]), decoder, new Writable({
    write(chunk: Buffer, _encoding, done) {
      length += chunk.length;
      if (length > limit) return done(new Error("Expanded module byte limit reached."));
      chunks.push(chunk);
      done();
    },
  }), { signal });
  if (decoder.bytesWritten !== bytes.length &&
      !(format === "gzip" && bytes.subarray(decoder.bytesWritten).every((byte) => byte === 0))) {
    throw new Error("Unconsumed compressed bytes.");
  }
  return Buffer.concat(chunks, length);
}

export async function inspectModuleImage(input: Buffer, limit: number, inputSha256: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const skipFrame = input.length >= 4 && skippableMagic(input.readUInt32LE(0));
  const compression = skipFrame ? "zstd" : (Object.keys(signatures) as (keyof typeof signatures)[])
    .find((name) => input.subarray(0, signatures[name].length).equals(signatures[name])) ?? "none";
  let bytes = input;
  try {
    if (compression === "xz") bytes = await readXz(input, limit, signal);
    else if (compression !== "none") bytes = await readCompressed(input, compression, limit, signal);
  } catch (error) {
    signal?.throwIfAborted();
    const missing = compression === "xz" && (error as NodeJS.ErrnoException).code === "ENOENT";
    return partial("linux-module", missing ? "The xz executable is unavailable." :
      "Compressed module could not be fully decoded within the read limits.", { moduleImage: { compression, bytes: null, sha256: null } });
  }
  signal?.throwIfAborted();
  const sha256 = compression === "none" ? inputSha256 : createHash("sha256").update(bytes).digest("hex");
  const moduleImage = { compression, bytes: bytes.length, sha256 };
  return { ...observeElf(bytes, "inspect-linux-module"), moduleImage };
}
