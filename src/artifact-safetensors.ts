import { labelLimit, observed, partial, safeNumber } from "./artifact-format.ts";
import { modelHeaderLimit, ModelHeaderReadError, type ModelHeaderReader } from "./model-header-reader.ts";

// https://github.com/safetensors/safetensors#format
// https://github.com/safetensors/safetensors/blob/main/safetensors/src/tensor.rs
const format = "safetensors";
const prefixSize = 8;
const tensorLimit = 32_768;
const metadataLimit = 1024;
const metadataValueLimit = 65_536;
const rankLimit = 64;
const maxU64 = 0xffff_ffff_ffff_ffffn;
const dtypeBits = new Map([
  ["F4", 4], ["F6_E2M3", 6], ["F6_E3M2", 6],
  ["BOOL", 8], ["I8", 8], ["U8", 8],
  ["F8_E5M2", 8], ["F8_E4M3", 8], ["F8_E8M0", 8], ["F8_E4M3FNUZ", 8], ["F8_E5M2FNUZ", 8],
  ["I16", 16], ["U16", 16], ["F16", 16], ["BF16", 16],
  ["I32", 32], ["U32", 32], ["F32", 32],
  ["I64", 64], ["U64", 64], ["F64", 64], ["C64", 64],
]);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

type TensorDescriptor = {
  dtype: string;
  shape: number[];
  begin: number;
  end: number;
};
type TensorDeclaration = TensorDescriptor & {
  name: string;
  dtypeBits: number | null;
  headerOffset: number;
  headerSizeBytes: number;
};
type HeaderCoverage = "incomplete" | "invalid";

class SafetensorsHeaderError extends Error {
  coverage: HeaderCoverage;

  constructor(coverage: HeaderCoverage, message: string) {
    super(message);
    this.coverage = coverage;
  }
}

function digit(byte: number) {
  return byte >= 0x30 && byte <= 0x39;
}

class HeaderParser {
  bytes: Buffer;
  offset = 0;

  constructor(bytes: Buffer) {
    this.bytes = bytes;
  }

  skipSpace() {
    while (true) {
      const byte = this.bytes[this.offset];
      if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) return;
      this.offset++;
    }
  }

  match(token: string) {
    this.skipSpace();
    if (this.bytes[this.offset] !== token.charCodeAt(0)) return false;
    this.offset++;
    return true;
  }

  expect(token: string, context: string) {
    if (!this.match(token)) throw new SafetensorsHeaderError("invalid", "Invalid safetensors " + context + ".");
  }

  string(context: string, limit = labelLimit) {
    this.skipSpace();
    const start = this.offset;
    this.expect('"', context);
    while (this.offset < this.bytes.length) {
      const byte = this.bytes[this.offset++];
      if (this.offset - start > limit + 2) {
        throw new SafetensorsHeaderError("incomplete", "Safetensors " + context + " byte limit reached.");
      }
      if (byte === 0x5c) {
        this.offset++;
      } else if (byte === 0x22) {
        try {
          const value: string = JSON.parse(utf8.decode(this.bytes.subarray(start, this.offset)));
          if (value.isWellFormed()) return value;
        } catch {
          // Invalid UTF-8 or invalid JSON string escaping.
        }
        break;
      }
    }
    throw new SafetensorsHeaderError("invalid", "Invalid safetensors UTF-8 JSON string in " + context + ".");
  }

  uint(context: string) {
    this.skipSpace();
    const start = this.offset;
    const first = this.bytes[this.offset];
    if (!digit(first)) throw new SafetensorsHeaderError("invalid", "Invalid safetensors unsigned integer in " + context + ".");
    this.offset++;
    if (first !== 0x30) {
      while (digit(this.bytes[this.offset])) {
        if (++this.offset - start > 20) {
          throw new SafetensorsHeaderError("invalid", "Safetensors unsigned integer exceeds 64 bits in " + context + ".");
        }
      }
    }
    const integer = BigInt(this.bytes.toString("ascii", start, this.offset));
    if (integer > maxU64) {
      throw new SafetensorsHeaderError("invalid", "Safetensors unsigned integer exceeds 64 bits in " + context + ".");
    }
    const value = safeNumber(integer);
    if (value === null) {
      throw new SafetensorsHeaderError("incomplete", "Safetensors " + context + " exceeds the exact integer range.");
    }
    return value;
  }

  object(context: string, member: (key: string, start: number) => void) {
    this.expect("{", context);
    if (this.match("}")) return;
    const keys = new Set<string>();
    do {
      this.skipSpace();
      const start = this.offset;
      const key = this.string(context + " key");
      if (keys.has(key)) throw new SafetensorsHeaderError("invalid", "Duplicate key in safetensors " + context + ".");
      keys.add(key);
      this.expect(":", context + " property");
      member(key, start);
    } while (this.match(","));
    this.expect("}", context);
  }

  shape() {
    const dimensions: number[] = [];
    this.expect("[", "tensor shape");
    if (this.match("]")) return dimensions;
    do {
      if (dimensions.length >= rankLimit) throw new SafetensorsHeaderError("incomplete", "Safetensors tensor rank limit reached.");
      dimensions.push(this.uint("tensor shape"));
    } while (this.match(","));
    this.expect("]", "tensor shape");
    return dimensions;
  }

  dataOffsets(): [number, number] {
    this.expect("[", "data_offsets");
    const begin = this.uint("data_offsets");
    this.expect(",", "data_offsets");
    const end = this.uint("data_offsets");
    this.expect("]", "data_offsets");
    return [begin, end];
  }

  descriptor(): TensorDescriptor {
    let dtype: string | undefined;
    let shape: number[] | undefined;
    let offsets: [number, number] | undefined;
    this.object("tensor declaration", (name) => {
      switch (name) {
        case "dtype": dtype = this.string("tensor dtype"); break;
        case "shape": shape = this.shape(); break;
        case "data_offsets": offsets = this.dataOffsets(); break;
        default: throw new SafetensorsHeaderError("incomplete", "Unsupported safetensors tensor declaration field.");
      }
    });
    if (dtype === undefined || shape === undefined || offsets === undefined) {
      throw new SafetensorsHeaderError("invalid", "Missing safetensors tensor dtype, shape or data_offsets.");
    }
    return { dtype, shape, begin: offsets[0], end: offsets[1] };
  }
}

function parseHeader(bytes: Buffer, dataStart: number) {
  if (bytes[0] !== 0x7b) throw new SafetensorsHeaderError("invalid", "Safetensors JSON header must begin with an object.");
  const parser = new HeaderParser(bytes);
  const tensors: TensorDeclaration[] = [];
  const metadata = new Map<string, string>();
  parser.object("header", (name, start) => {
    if (name === "__metadata__") {
      parser.object("metadata", (key) => {
        if (metadata.size >= metadataLimit) throw new SafetensorsHeaderError("incomplete", "Safetensors metadata entry limit reached.");
        metadata.set(key, parser.string("metadata value", metadataValueLimit));
      });
      return;
    }
    if (tensors.length >= tensorLimit) throw new SafetensorsHeaderError("incomplete", "Safetensors tensor inventory limit reached.");
    const descriptor = parser.descriptor();
    if (Math.max(descriptor.begin, descriptor.end) > Number.MAX_SAFE_INTEGER - dataStart) {
      throw new SafetensorsHeaderError("incomplete", "Safetensors absolute tensor offset exceeds the exact integer range.");
    }
    tensors.push({ name, ...descriptor, dtypeBits: dtypeBits.get(descriptor.dtype) ?? null,
      headerOffset: prefixSize + start, headerSizeBytes: parser.offset - start });
  });
  const headerJsonSizeBytes = parser.offset;
  while (bytes[parser.offset] === 0x20) parser.offset++;
  if (parser.offset !== bytes.length) throw new SafetensorsHeaderError("invalid", "Invalid safetensors header padding or trailing data.");
  return { tensors, metadata: Object.fromEntries(metadata), metadataCount: metadata.size, headerJsonSizeBytes };
}

function assessStorage(tensors: TensorDeclaration[], dataSizeBytes: number) {
  let coveredEnd = 0;
  let unsupported = false;
  const byOffset = [...tensors].sort((left, right) => left.begin - right.begin || left.end - right.end);
  for (const { shape, begin, end, dtypeBits } of byOffset) {
    if (end < begin) return { storageStatus: "invalid", reason: "Reversed safetensors tensor offsets." };
    if (begin < coveredEnd) return { storageStatus: "invalid", reason: "Overlapping safetensors tensor offsets." };
    if (begin > coveredEnd) return { storageStatus: "invalid", reason: "Gap in safetensors storage indexing." };
    if (dtypeBits === null) {
      unsupported = true;
    } else {
      const elements = shape.includes(0) ? 0n : shape.reduce((total, dimension) => total * BigInt(dimension), 1n);
      const bits = elements * BigInt(dtypeBits);
      if (bits % 8n !== 0n) return { storageStatus: "invalid", reason: "Safetensors tensor size is not byte-aligned." };
      if (bits / 8n !== BigInt(end - begin)) {
        return { storageStatus: "invalid", reason: "Safetensors storage length disagrees with tensor shape and dtype width." };
      }
    }
    coveredEnd = end;
  }
  if (coveredEnd > dataSizeBytes) return { storageStatus: "truncated", reason: "Truncated safetensors storage after the header." };
  if (coveredEnd < dataSizeBytes) return { storageStatus: "invalid", reason: "Safetensors storage contains unindexed trailing bytes." };
  if (unsupported) return { storageStatus: "unverified", reason: "Unsupported safetensors dtype." };
  return { storageStatus: "consistent", reason: null };
}

export async function observeSafetensors(reader: ModelHeaderReader): Promise<Record<string, unknown>> {
  const fields = { headerOffset: prefixSize, headerLength: null as number | string | null,
    dataStart: null as number | string | null, dataSizeBytes: null as number | null };
  const incomplete = (reason: string, headerCoverage: HeaderCoverage = "incomplete") =>
    partial(format, reason, { ...fields, headerCoverage, storageStatus: "unverified",
      tensorCount: null, metadataCount: null, tensors: [], metadata: {} });
  let reading = "length prefix";
  try {
    const prefix = await reader.read(prefixSize);
    const length = prefix.readBigUInt64LE(0);
    const offset = length + BigInt(prefixSize);
    const dataStart = safeNumber(offset);
    fields.headerLength = safeNumber(length) ?? length.toString();
    fields.dataStart = dataStart ?? offset.toString();
    if (length < 2n) return incomplete("Invalid safetensors header length.", "invalid");
    if (offset > BigInt(reader.size)) return incomplete("Truncated safetensors JSON header.");
    if (offset > BigInt(Math.min(reader.limit, modelHeaderLimit))) return incomplete("Safetensors header byte limit reached.");
    // The budget and file size checks above bound both values before the read.
    const start = Number(offset);
    const dataSizeBytes = reader.size - start;
    fields.dataSizeBytes = dataSizeBytes;
    reading = "JSON header";
    const bytes = await reader.read(Number(length));
    const { tensors, ...header } = parseHeader(bytes, start);
    const { reason, storageStatus } = assessStorage(tensors, dataSizeBytes);
    const output = { ...fields, ...header, headerCoverage: "complete", storageStatus, tensorCount: tensors.length,
      tensors: tensors.map(({ begin, end, ...tensor }) => ({
        ...tensor, dataOffset: start + begin, sizeBytes: end >= begin ? end - begin : null,
      })) };
    return reason === null ? observed(format, output) : partial(format, reason, output);
  } catch (error) {
    if (error instanceof SafetensorsHeaderError) return incomplete(error.message, error.coverage);
    if (error instanceof ModelHeaderReadError) {
      return incomplete(error.reason === "truncated"
        ? "Truncated safetensors " + reading + "." : "Safetensors header byte limit reached.");
    }
    throw error;
  }
}
