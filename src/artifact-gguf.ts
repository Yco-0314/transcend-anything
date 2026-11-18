import { ModelHeaderReadError, type ModelHeaderReader } from "./model-header-reader.ts";

const magic = Buffer.from("GGUF");
const metadataTypes = [
  "uint8", "int8", "uint16", "int16", "uint32", "int32", "float32", "bool",
  "string", "array", "uint64", "int64", "float64",
] as const;
const scalarWidths = [1, 1, 2, 2, 4, 4, 4, 1, 0, 0, 8, 8, 8] as const;

// GGML's numeric type IDs and block layouts are defined in include/ggml.h,
// src/ggml.c and src/ggml-common.h. Removed IDs have no current storage layout.
const tensorTypes = new Map<number, readonly [dtype: string, elements: bigint, bytes: bigint]>([
  [0, ["F32", 1n, 4n]], [1, ["F16", 1n, 2n]],
  [2, ["Q4_0", 32n, 18n]], [3, ["Q4_1", 32n, 20n]],
  [6, ["Q5_0", 32n, 22n]], [7, ["Q5_1", 32n, 24n]],
  [8, ["Q8_0", 32n, 34n]], [9, ["Q8_1", 32n, 36n]],
  [10, ["Q2_K", 256n, 84n]], [11, ["Q3_K", 256n, 110n]],
  [12, ["Q4_K", 256n, 144n]], [13, ["Q5_K", 256n, 176n]],
  [14, ["Q6_K", 256n, 210n]], [15, ["Q8_K", 256n, 292n]],
  [16, ["IQ2_XXS", 256n, 66n]], [17, ["IQ2_XS", 256n, 74n]],
  [18, ["IQ3_XXS", 256n, 98n]], [19, ["IQ1_S", 256n, 50n]],
  [20, ["IQ4_NL", 32n, 18n]], [21, ["IQ3_S", 256n, 110n]],
  [22, ["IQ2_S", 256n, 82n]], [23, ["IQ4_XS", 256n, 136n]],
  [24, ["I8", 1n, 1n]], [25, ["I16", 1n, 2n]], [26, ["I32", 1n, 4n]],
  [27, ["I64", 1n, 8n]], [28, ["F64", 1n, 8n]],
  [29, ["IQ1_M", 256n, 56n]], [30, ["BF16", 1n, 2n]],
  [34, ["TQ1_0", 256n, 54n]], [35, ["TQ2_0", 256n, 66n]],
  [39, ["MXFP4", 32n, 17n]], [40, ["NVFP4", 64n, 36n]],
  [41, ["Q1_0", 128n, 18n]], [42, ["Q2_0", 64n, 18n]], [43, ["F8_E4M3", 1n, 1n]],
]);

const maxEntries = 16_384n;
const maxVariableElements = 300_000;
const maxMetadataStringBytes = 1024n * 1024n;
const maxInlineStringBytes = 1024;
const maxInlineArrayElements = 16;
const maxStringArrayReadAhead = 64 * 1024;
const safe = BigInt(Number.MAX_SAFE_INTEGER);
const exactInteger = (value: bigint) => value >= -safe && value <= safe ? Number(value) : String(value);

type Coverage = "complete" | "incomplete" | "invalid";
type StorageStatus = "consistent" | "truncated" | "invalid" | "unverified";
type Value = string | number | boolean | { byteLength: number } | ArrayDeclaration;
type ArrayDeclaration = { elementType: string; count: number; preview: Value[] };
type MetadataEntry = { key: string; type: string; value: Value | Value[]; elementType?: string;
  headerOffset: number; headerSizeBytes: number };
type TensorDeclaration = { name: string; dtypeId: number; shape: bigint[]; relativeOffset: bigint;
  headerOffset: number; headerSizeBytes: number };

class DeclarationError extends Error {
  readonly coverage: Exclude<Coverage, "complete">;
  constructor(reason: string, coverage: Exclude<Coverage, "complete"> = "invalid") {
    super(reason);
    this.coverage = coverage;
  }
}

function describeStorage(declarations: TensorDeclaration[], fileSize: number, headerLength: number, alignment: number | null) {
  let dataStart: number | null = null;
  if (alignment !== null) {
    const aligned = Math.ceil(headerLength / alignment) * alignment;
    dataStart = declarations.length === 0 && aligned > fileSize ? headerLength : aligned;
  }
  const dataSizeBytes = dataStart !== null && dataStart <= fileSize ? fileSize - dataStart : null;
  const fileEnd = BigInt(fileSize);
  const occupied: { start: bigint; end: bigint }[] = [];
  const problems = new Map<StorageStatus, string>();
  if (alignment === null) problems.set("invalid", "invalid-alignment");
  if (dataStart !== null && dataStart > fileSize) problems.set("truncated", "missing-data-section");

  const tensors = declarations.map(({ dtypeId, shape, relativeOffset, ...rest }) => {
    const type = tensorTypes.get(dtypeId);
    let size: bigint | null = null;
    if (type) {
      const [, elements, bytes] = type;
      const row = shape[0] ?? 1n;
      if (row % elements === 0n) {
        size = shape.slice(1).reduce((product, dim) => product * dim, row / elements * bytes);
      } else {
        problems.set("invalid", "nondivisible-tensor-row");
      }
    } else {
      problems.set("unverified", "unsupported-tensor-type");
    }
    if (alignment !== null && relativeOffset % BigInt(alignment) !== 0n) {
      problems.set("invalid", "misaligned-tensor-offset");
    }
    const start = dataStart === null ? null : BigInt(dataStart) + relativeOffset;
    if (start !== null) {
      if (start > fileEnd || (size !== null && start + size > fileEnd)) {
        problems.set("truncated", "tensor-past-end");
      }
      if (size !== null && size > 0n) occupied.push({ start, end: start + size });
    }
    return {
      ...rest, dtype: type?.[0] ?? null, dtypeId, shape: shape.map(exactInteger),
      relativeDataOffset: exactInteger(relativeOffset),
      dataOffset: start === null ? null : exactInteger(start), sizeBytes: size === null ? null : exactInteger(size),
    };
  });
  occupied.sort((a, b) => a.start < b.start ? -1 : a.start > b.start ? 1 : 0);
  if (occupied.some(({ start }, index) => index > 0 && start < occupied[index - 1].end)) {
    problems.set("invalid", "overlapping-tensors");
  }
  const storageStatus: StorageStatus = problems.has("invalid") ? "invalid"
    : problems.has("truncated") ? "truncated" : problems.has("unverified") ? "unverified" : "consistent";
  return { dataStart, dataSizeBytes, tensors, storageStatus, storageReason: problems.get(storageStatus) };
}

export async function observeGguf(reader: ModelHeaderReader): Promise<Record<string, unknown>> {
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const entries: MetadataEntry[] = [];
  const metadataKeys = new Set<string>();
  const tensorNames = new Set<string>();
  const declarations: TensorDeclaration[] = [];
  let version: number | undefined;
  let endianness: "little" | "big" | undefined;
  let metadataCount: number | string | undefined;
  let tensorCount: number | string | undefined;
  let alignment: number | null = 32;
  let variableElements = 0;

  const uint32 = (bytes: Buffer, offset = 0) =>
    endianness === "big" ? bytes.readUInt32BE(offset) : bytes.readUInt32LE(offset);
  const uint64 = (bytes: Buffer, offset = 0) =>
    endianness === "big" ? bytes.readBigUInt64BE(offset) : bytes.readBigUInt64LE(offset);

  async function textBytes(maximum: bigint, reason: string, coverage?: "incomplete", followingHeaderBytes = 0) {
    const length = uint64(await reader.read(8, followingHeaderBytes));
    if (length > maximum) throw new DeclarationError(reason, coverage);
    return reader.read(Number(length));
  }

  function text(bytes: Buffer) {
    try {
      return utf8.decode(bytes);
    } catch {
      throw new DeclarationError("invalid-utf8");
    }
  }

  function scalar(type: number, bytes: Buffer, offset = 0): Value {
    const big = endianness === "big";
    switch (type) {
      case 0: return bytes.readUInt8(offset);
      case 1: return bytes.readInt8(offset);
      case 2: return big ? bytes.readUInt16BE(offset) : bytes.readUInt16LE(offset);
      case 3: return big ? bytes.readInt16BE(offset) : bytes.readInt16LE(offset);
      case 4: return uint32(bytes, offset);
      case 5: return big ? bytes.readInt32BE(offset) : bytes.readInt32LE(offset);
      case 7: {
        const flag = bytes.readUInt8(offset);
        if (flag > 1) throw new DeclarationError("invalid-boolean");
        return flag === 1;
      }
      case 10: return exactInteger(uint64(bytes, offset));
      case 11: return exactInteger(big ? bytes.readBigInt64BE(offset) : bytes.readBigInt64LE(offset));
      default: {
        const value = type === 6
          ? (big ? bytes.readFloatBE(offset) : bytes.readFloatLE(offset))
          : (big ? bytes.readDoubleBE(offset) : bytes.readDoubleLE(offset));
        if (Object.is(value, -0)) return "-0";
        return Number.isFinite(value) ? value : String(value);
      }
    }
  }

  async function metadataValue(type: number, retain: boolean, depth = 0, followingHeaderBytes = 0): Promise<Value | undefined> {
    if (type >= metadataTypes.length) throw new DeclarationError("unsupported-metadata-type", "incomplete");
    if (type === 8) {
      const bytes = await textBytes(maxMetadataStringBytes, "metadata-string-limit", "incomplete", followingHeaderBytes);
      const value = text(bytes);
      if (retain) return bytes.length <= maxInlineStringBytes ? value : { byteLength: bytes.length };
    } else if (type === 9) {
      if (depth === 8) throw new DeclarationError("metadata-depth-limit", "incomplete");
      const descriptor = await reader.read(12);
      const element = uint32(descriptor);
      if (element >= metadataTypes.length) throw new DeclarationError("unsupported-metadata-type", "incomplete");
      const count = uint64(descriptor, 4);
      const preview: Value[] = [];
      const width = scalarWidths[element];
      if (width) {
        const length = count * BigInt(width);
        if (length > safe) throw new DeclarationError("metadata-array-limit", "incomplete");
        const bytes = await reader.read(Number(length));
        if (element === 7 && bytes.some((flag) => flag > 1)) throw new DeclarationError("invalid-boolean");
        if (retain) {
          for (let index = 0; index < Math.min(maxInlineArrayElements, Number(count)); index++) {
            preview.push(scalar(element, bytes, index * width));
          }
        }
      } else {
        if (count > BigInt(maxVariableElements - variableElements)) {
          throw new DeclarationError("metadata-array-limit", "incomplete");
        }
        const elements = Number(count);
        variableElements += elements;
        for (let index = 0; index < elements; index++) {
          // Every remaining string has at least an eight-byte length within the header.
          const next = element === 8 ? Math.min((elements - index - 1) * 8, maxStringArrayReadAhead) : 0;
          const value = await metadataValue(element, retain && index < maxInlineArrayElements, depth + 1, next);
          if (value !== undefined) preview.push(value);
        }
      }
      if (retain) return { elementType: metadataTypes[element], count: Number(count), preview };
    } else {
      const bytes = await reader.read(scalarWidths[type]);
      if (retain || type === 7) return scalar(type, bytes);
    }
  }

  function base() {
    return {
      format: "gguf", version, endianness, headerLength: reader.offset, metadataCount, tensorCount, alignment,
      metadata: Object.fromEntries(entries.map(({ key, value }) => [key, value])), metadataEntries: entries,
    };
  }

  try {
    if (!(await reader.read(magic.length)).equals(magic)) return { format: "gguf", status: "unrecognized" };
    const versionBytes = await reader.read(4);
    version = versionBytes.readUInt32LE();
    if (version === 2 || version === 3) endianness = "little";
    else if (versionBytes.readUInt32BE() === 3) {
      version = 3;
      endianness = "big";
    } else {
      throw new DeclarationError("unsupported-version", "incomplete");
    }
    const counts = await reader.read(16);
    const tensors = uint64(counts);
    const metadata = uint64(counts, 8);
    tensorCount = exactInteger(tensors);
    metadataCount = exactInteger(metadata);
    if (metadata > maxEntries) throw new DeclarationError("metadata-count-limit", "incomplete");
    for (let index = 0; index < Number(metadata); index++) {
      const headerOffset = reader.offset;
      const key = text(await textBytes(65_535n, "invalid-metadata-key"));
      if (!/^[a-z0-9_]+(?:\.[a-z0-9_]+)*$/u.test(key)) throw new DeclarationError("invalid-metadata-key");
      if (metadataKeys.has(key)) throw new DeclarationError("duplicate-metadata-key");
      metadataKeys.add(key);
      const type = uint32(await reader.read(4));
      const decoded = await metadataValue(type, true);
      const array = type === 9 ? decoded as ArrayDeclaration : undefined;
      const value = array && array.preview.length === array.count ? array.preview : decoded;
      entries.push({ key, type: metadataTypes[type], value, ...(array ? { elementType: array.elementType } : {}),
        headerOffset, headerSizeBytes: reader.offset - headerOffset });
      if (key === "general.alignment") alignment = type === 4 && typeof value === "number" &&
        value > 0 && value % 8 === 0 ? value : null;
    }
    if (tensors > maxEntries) throw new DeclarationError("tensor-count-limit", "incomplete");
    for (let index = 0; index < Number(tensors); index++) {
      const headerOffset = reader.offset;
      const name = text(await textBytes(64n, "invalid-tensor-name"));
      if (!name || name.includes("\0")) throw new DeclarationError("invalid-tensor-name");
      if (tensorNames.has(name)) throw new DeclarationError("duplicate-tensor-name");
      tensorNames.add(name);
      const dimensions = uint32(await reader.read(4));
      if (dimensions > 4) throw new DeclarationError("invalid-tensor-rank");
      const descriptor = await reader.read(dimensions * 8 + 12);
      const shape = Array.from({ length: dimensions }, (_, dim) => uint64(descriptor, dim * 8));
      const dtypeId = uint32(descriptor, dimensions * 8);
      const relativeOffset = uint64(descriptor, dimensions * 8 + 4);
      declarations.push({ name, shape, dtypeId, relativeOffset, headerOffset, headerSizeBytes: reader.offset - headerOffset });
    }
  } catch (error) {
    if (!(error instanceof ModelHeaderReadError) && !(error instanceof DeclarationError)) throw error;
    const headerCoverage = error instanceof DeclarationError ? error.coverage : "incomplete";
    const reason = error instanceof DeclarationError ? error.message
      : error.reason === "limit" ? "header-byte-limit" : "truncated-header";
    return {
      ...base(), status: "partial", headerCoverage, reason, storageStatus: "unverified", dataStart: null, dataSizeBytes: null,
      tensors: declarations.map(({ dtypeId, shape, relativeOffset, ...rest }) => ({
        ...rest, dtype: tensorTypes.get(dtypeId)?.[0] ?? null, dtypeId, shape: shape.map(exactInteger),
        relativeDataOffset: exactInteger(relativeOffset), dataOffset: null, sizeBytes: null,
      })),
    };
  }
  const storage = describeStorage(declarations, reader.size, reader.offset, alignment);
  return { ...base(), ...storage, status: storage.storageStatus === "consistent" ? "observed" : "partial", headerCoverage: "complete" };
}
