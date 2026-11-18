import { TextDecoder } from "node:util";
import { hasBytes, inventoryLimit, labelLimit, observed, partial, unrecognized } from "./artifact-format.ts";

const magic = Buffer.from("SQLite format 3\0", "ascii");
const encodings = [null, "UTF-8", "UTF-16le", "UTF-16be"] as const;
const pageVisitLimit = 4096;
const treeDepthLimit = 32;
const recordByteLimit = 256 * 1024;
const integerSizes = [0, 1, 2, 3, 4, 6, 8];

type SchemaObject = {
  type: "table" | "index" | "view" | "trigger";
  name: string;
  tableName: string;
  rootPage: number | null;
};

class SchemaReadError extends Error {}

export function isSqliteCandidate(bytes: Buffer): boolean {
  return bytes.subarray(0, magic.length).equals(magic);
}

function varint(bytes: Buffer, start: number, end: number): { value: bigint; next: number } {
  let value = 0n;
  for (let offset = start; offset < Math.min(start + 9, end); offset++) {
    const byte = bytes[offset];
    if (offset === start + 8) return { value: (value << 8n) | BigInt(byte), next: offset + 1 };
    value = (value << 7n) | BigInt(byte & 0x7f);
    if (byte < 0x80) return { value, next: offset + 1 };
  }
  throw new SchemaReadError("Truncated SQLite schema varint.");
}

function localPayloadSize(payloadSize: number, usableSize: number): number {
  const maxLocal = usableSize - 35;
  if (payloadSize <= maxLocal) return payloadSize;
  const minLocal = Math.floor((usableSize - 12) * 32 / 255) - 23;
  const candidate = minLocal + (payloadSize - minLocal) % (usableSize - 4);
  return candidate <= maxLocal ? candidate : minLocal;
}

function schemaRecord(payload: Buffer, decoder: TextDecoder, pageCount: number, schemaFormat: number): SchemaObject {
  const header = varint(payload, 0, payload.length);
  const headerSize = Number(header.value);
  if (headerSize > payload.length || headerSize < header.next) {
    throw new SchemaReadError("Invalid SQLite schema record header.");
  }
  let field = header.next;
  let valueOffset = headerSize;
  const labels: string[] = [];
  let rootPage: bigint | null = null;
  for (let column = 0; column < 5; column++) {
    const serial = varint(payload, field, headerSize);
    field = serial.next;
    const isText = serial.value >= 13n && serial.value % 2n === 1n;
    if (column === 3) {
      if (serial.value > 6n && (schemaFormat !== 4 || (serial.value !== 8n && serial.value !== 9n))) {
        throw new SchemaReadError("Invalid SQLite schema root page type.");
      }
      const type = Number(serial.value);
      const size = integerSizes[type] ?? 0;
      if (!hasBytes(payload.length, valueOffset, size)) throw new SchemaReadError("Truncated SQLite schema root page.");
      if (type === 6) rootPage = payload.readBigInt64BE(valueOffset);
      else if (type >= 8) rootPage = BigInt(type - 8);
      else if (type !== 0) rootPage = BigInt(payload.readIntBE(valueOffset, size));
      valueOffset += size;
      continue;
    }
    if (column === 4 && serial.value === 0n) continue;
    if (!isText) throw new SchemaReadError("Invalid SQLite schema record field type.");
    const size = Number((serial.value - 13n) / 2n);
    if (!hasBytes(payload.length, valueOffset, size)) throw new SchemaReadError("Truncated SQLite schema text field.");
    if (column < 3) {
      if (size > labelLimit) throw new SchemaReadError("SQLite schema name byte limit reached.");
      try {
        labels.push(decoder.decode(payload.subarray(valueOffset, valueOffset + size)));
      } catch {
        throw new SchemaReadError("Invalid SQLite schema text encoding.");
      }
    }
    valueOffset += size;
  }
  if (field !== headerSize || valueOffset !== payload.length) {
    throw new SchemaReadError("Invalid SQLite schema record length.");
  }
  const [type, name, tableName] = labels;
  if (type !== "table" && type !== "index" && type !== "view" && type !== "trigger") {
    throw new SchemaReadError("Unknown SQLite schema object type.");
  }
  if (name.includes("\0") || tableName.includes("\0")) {
    throw new SchemaReadError("Invalid SQLite schema object name.");
  }
  if ((rootPage !== null && (rootPage < 0n || rootPage === 1n || rootPage > BigInt(pageCount)))
    || (type === "index" && (rootPage === null || rootPage === 0n))
    || ((type === "view" || type === "trigger") && rootPage !== 0n && rootPage !== null)) {
    throw new SchemaReadError("Invalid SQLite schema root page.");
  }
  return { type, name, tableName, rootPage: rootPage === null ? null : Number(rootPage) };
}

// SQLite on-disk database header, table B-tree, overflow pages and schema records.
// https://www.sqlite.org/fileformat.html
export function observeSqlite(bytes: Buffer) {
  const format = "sqlite";
  if (!isSqliteCandidate(bytes)) return unrecognized("Expected a SQLite 3 database header.");
  if (bytes.length < 100) return partial(format, "Truncated SQLite database header.");
  const storedPageSize = bytes.readUInt16BE(16);
  const pageSize = storedPageSize === 1 ? 65536 : storedPageSize;
  if (pageSize < 512 || (pageSize & (pageSize - 1)) !== 0) return partial(format, "Invalid SQLite page size.");
  const availablePages = Math.floor(bytes.length / pageSize);
  const storedPageCount = bytes.readUInt32BE(28);
  const headerSizeValid = storedPageCount !== 0 && bytes.readUInt32BE(24) === bytes.readUInt32BE(92);
  const pageCount = headerSizeValid ? storedPageCount : availablePages;
  const pageCountSource = headerSizeValid ? "header" : "file-size";
  const writeVersion = bytes[18];
  const readVersion = bytes[19];
  const schemaFormat = bytes.readUInt32BE(44);
  const encoding = encodings[bytes.readUInt32BE(56)];
  const schemaObjects: SchemaObject[] = [];
  const fields = {
    scope: "main database file", pageSize, pageCount, pageCountSource, readVersion, writeVersion,
    schemaFormat, encoding: encoding ?? null, schemaObjects,
  };
  if (writeVersion < 1 || (readVersion !== 1 && readVersion !== 2)) {
    return partial(format, "Unsupported SQLite file format version.", fields);
  }
  if (schemaFormat > 4 || encoding === undefined) {
    return partial(format, "Unsupported SQLite schema format or encoding.", fields);
  }
  const usableSize = pageSize - bytes[20];
  if (usableSize < 480 || bytes[21] !== 64 || bytes[22] !== 32 || bytes[23] !== 32) {
    return partial(format, "Invalid SQLite reserved space or payload fractions.", fields);
  }

  const reasons = [];
  if (pageCount < 1 || pageCount > 0xfffffffe || pageCount * pageSize !== bytes.length) {
    reasons.push("SQLite database size and complete file pages do not agree.");
  }
  const decoder = encoding && new TextDecoder(encoding, { fatal: true, ignoreBOM: true });
  const visited = new Set<number>();

  function readPage(number: number): Buffer {
    if (number < 1 || number > pageCount || number > availablePages) {
      throw new SchemaReadError("SQLite schema page is outside the complete database pages.");
    }
    if (visited.has(number)) throw new SchemaReadError("SQLite schema contains a reused schema page.");
    if (visited.size >= pageVisitLimit) throw new SchemaReadError("SQLite schema page visit limit reached.");
    visited.add(number);
    const start = (number - 1) * pageSize;
    return bytes.subarray(start, start + usableSize);
  }

  function readPayload(page: Buffer, cell: number, end: number): Buffer {
    const size = varint(page, cell, end);
    if (size.value > BigInt(recordByteLimit)) throw new SchemaReadError("SQLite schema record byte limit reached.");
    const payloadSize = Number(size.value);
    const rowid = varint(page, size.next, end);
    const localSize = localPayloadSize(payloadSize, usableSize);
    const overflow = payloadSize > localSize;
    if (!hasBytes(end, rowid.next, localSize + (overflow ? 4 : 0))) {
      throw new SchemaReadError("Truncated SQLite schema cell payload.");
    }
    const local = page.subarray(rowid.next, rowid.next + localSize);
    if (!overflow) return local;
    const payload = Buffer.allocUnsafe(payloadSize);
    local.copy(payload);
    let written = localSize;
    let next = page.readUInt32BE(rowid.next + localSize);
    while (written < payloadSize) {
      const overflowPage = readPage(next);
      written += overflowPage.copy(payload, written, 4);
      next = overflowPage.readUInt32BE(0);
    }
    if (next !== 0) throw new SchemaReadError("Invalid SQLite schema overflow chain end.");
    return payload;
  }

  function visit(number: number, depth: number) {
    if (depth >= treeDepthLimit) throw new SchemaReadError("SQLite schema tree depth limit reached.");
    const page = readPage(number);
    const start = number === 1 ? 100 : 0;
    const interior = page[start] === 0x05;
    if (!interior && page[start] !== 0x0d) throw new SchemaReadError("Invalid SQLite schema B-tree page type.");
    const pointerStart = start + (interior ? 12 : 8);
    const count = page.readUInt16BE(start + 3);
    const contentStart = page.readUInt16BE(start + 5) || 65536;
    if (pointerStart + 2 * count > contentStart || contentStart > usableSize) {
      throw new SchemaReadError("Invalid SQLite schema cell pointer array.");
    }
    const pointers = Array.from({ length: count }, (_, index) => page.readUInt16BE(pointerStart + 2 * index));
    const sorted = [...pointers].sort((a, b) => a - b);
    const cellEnds = new Map<number, number>();
    for (const [index, cell] of sorted.entries()) {
      const end = sorted[index + 1] ?? usableSize;
      if (cell < contentStart || cell >= end) throw new SchemaReadError("Invalid SQLite schema cell pointer.");
      cellEnds.set(cell, end);
    }
    for (const cell of pointers) {
      const end = cellEnds.get(cell)!;
      if (interior) {
        if (!hasBytes(end, cell, 4)) throw new SchemaReadError("Truncated SQLite schema child pointer.");
        varint(page, cell + 4, end);
        visit(page.readUInt32BE(cell), depth + 1);
        continue;
      }
      if (schemaObjects.length >= inventoryLimit) throw new SchemaReadError("SQLite schema object limit reached.");
      if (!decoder || schemaFormat === 0) throw new SchemaReadError("SQLite schema record lacks a format or encoding.");
      schemaObjects.push(schemaRecord(readPayload(page, cell, end), decoder, pageCount, schemaFormat));
    }
    if (interior) visit(page.readUInt32BE(start + 8), depth + 1);
  }

  try {
    visit(1, 0);
  } catch (error) {
    if (!(error instanceof SchemaReadError)) throw error;
    reasons.push(error.message);
  }
  return reasons.length ? partial(format, reasons.join(" "), fields) : observed(format, fields);
}
