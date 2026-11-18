import { constants } from "node:fs";
import { open } from "node:fs/promises";

export const modelHeaderLimit = 16 * 1024 * 1024;

export type ModelHeaderReader = {
  readonly size: number;
  readonly offset: number;
  readonly limit: number;
  read(length: number, followingHeaderBytes?: number): Promise<Buffer>;
};

export class ModelHeaderReadError extends Error {
  readonly reason: "truncated" | "limit";

  constructor(reason: "truncated" | "limit") {
    super(reason === "truncated" ? "Model header extends past the file." : "Model header byte limit reached.");
    this.reason = reason;
  }
}

type Observe = (reader: ModelHeaderReader, peek: (length: number) => Promise<Buffer>) => Promise<Record<string, unknown>>;
type ReadInto = (bytes: Buffer, offset: number, length: number) => Promise<number>;

async function observePrefix(size: number, readInto: ReadInto, observe: Observe, signal?: AbortSignal) {
  let bytes = Buffer.alloc(0);
  let filled = 0;
  let offset = 0;
  async function fill(end: number) {
    signal?.throwIfAborted();
    if (end > size) throw new ModelHeaderReadError("truncated");
    if (end > modelHeaderLimit) throw new ModelHeaderReadError("limit");
    if (end > bytes.length) {
      const grown = Buffer.allocUnsafe(Math.min(modelHeaderLimit, Math.max(end, 64, bytes.length * 2)));
      bytes.copy(grown, 0, 0, filled);
      bytes = grown;
    }
    while (filled < end) {
      const count = await readInto(bytes, filled, end - filled);
      if (count === 0) throw new Error("Model header bytes are missing or changed while reading.");
      filled += count;
    }
    return bytes.subarray(0, end);
  }

  const reader: ModelHeaderReader = {
    size,
    limit: modelHeaderLimit,
    get offset() { return offset; },
    async read(length, followingHeaderBytes = 0) {
      if (!Number.isSafeInteger(length) || length < 0) throw new RangeError("Invalid model header read size.");
      const start = offset;
      const end = start + length;
      // The parser may supply a lower bound for contiguous header bytes after this field.
      const needed = end > filled && end <= size && end <= modelHeaderLimit
        ? Math.min(end + followingHeaderBytes, size, modelHeaderLimit) : end;
      const result = await fill(needed);
      offset = end;
      return result.subarray(start, end);
    },
  };
  const observation = await observe(reader, fill);
  return { header: bytes.subarray(0, filled), observation };
}

export async function readModelHeaderFile(path: string, observe: Observe, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const source = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await source.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error("Model inspection requires a regular file with a representable size.");
    }
    const size = Number(before.size);
    const result = await observePrefix(size, async (bytes, offset, length) =>
      (await source.read(bytes, offset, length, offset)).bytesRead, observe, signal);
    const after = await source.stat({ bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new Error("Model file changed while reading the header.");
    }
    return { size, ...result };
  } finally {
    await source.close();
  }
}

export async function replayModelHeader(header: Buffer, size: number, observe: Observe) {
  const result = await observePrefix(size, async (bytes, offset, length) =>
    offset >= header.length ? 0 : header.copy(bytes, offset, offset, offset + length), observe);
  if (result.header.length !== header.length) throw new Error("Model archive contains bytes outside its observed header.");
  return result.observation;
}
