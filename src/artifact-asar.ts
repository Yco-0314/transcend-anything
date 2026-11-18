import { hasBytes, inventoryLimit, labelLimit, observed, partial, unrecognized } from "./artifact-format.ts";

const indexByteLimit = 2 * 1024 * 1024;
const depthLimit = 32;

type ObjectRecord = Record<string, unknown>;

function record(value: unknown): ObjectRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as ObjectRecord : null;
}

export function isAsarCandidate(bytes: Buffer): boolean {
  return bytes.length >= 4 && bytes.readUInt32LE(0) === 4;
}

// Electron ASAR format, Pickle-framed length and JSON index.
// https://github.com/electron/asar#format
export function observeAsar(bytes: Buffer) {
  const format = "asar";
  if (!isAsarCandidate(bytes)) return unrecognized("Expected ASAR index framing.");
  if (bytes.length < 16) return partial(format, "Truncated ASAR index framing.");
  const headerBytes = bytes.readUInt32LE(4);
  const picklePayloadBytes = bytes.readUInt32LE(8);
  const jsonBytes = bytes.readUInt32LE(12);
  if (headerBytes > indexByteLimit) return partial(format, "ASAR index byte limit reached.");
  const alignedJsonBytes = Math.ceil(jsonBytes / 4) * 4;
  if (!hasBytes(bytes.length, 8, headerBytes) || headerBytes !== picklePayloadBytes + 4
    || picklePayloadBytes !== alignedJsonBytes + 4 || jsonBytes === 0) {
    return partial(format, "Invalid ASAR index framing.");
  }
  let index: ObjectRecord | null;
  try {
    const json = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(16, 16 + jsonBytes));
    index = record(JSON.parse(json));
  } catch {
    return partial(format, "ASAR index is not valid UTF-8 JSON.");
  }
  const files = record(index?.files);
  if (files === null) return partial(format, "ASAR directory index is unavailable.");
  const payloadBytes = bytes.length - 8 - headerBytes;
  const entries: Record<string, unknown>[] = [];
  const reasons = new Set<string>();
  let scanned = 0;
  function visit(directory: ObjectRecord, parent: string, depth: number) {
    if (depth === depthLimit) {
      reasons.add("ASAR inventory depth limit reached.");
      return;
    }
    for (const name of Object.keys(directory)) {
      if (scanned === inventoryLimit) {
        reasons.add("ASAR inventory entry limit reached.");
        return;
      }
      scanned++;
      const path = parent ? `${parent}/${name}` : name;
      const node = record(directory[name]);
      if (node === null || !name || name === "." || name === ".." || /[\/\\\u0000]/u.test(name) || Buffer.byteLength(path) > labelLimit) {
        reasons.add("One or more ASAR inventory entries have invalid or oversized names or records.");
        continue;
      }
      if (Object.hasOwn(node, "files")) {
        const children = record(node.files);
        if (children === null) reasons.add("One or more ASAR directory records are invalid.");
        else {
          entries.push({ path, kind: "directory" });
          visit(children, path, depth + 1);
        }
        continue;
      }
      if (typeof node.link === "string") {
        entries.push({ path, kind: "link" });
        continue;
      }
      const sizeBytes = typeof node.size === "number" && Number.isSafeInteger(node.size) && node.size >= 0 ? node.size : null;
      if (sizeBytes === null) reasons.add("One or more ASAR file sizes are invalid.");
      if (node.unpacked === true) {
        entries.push({ path, kind: "unpacked", sizeBytes });
        continue;
      }
      const offset = typeof node.offset === "string" && /^\d{1,20}$/u.test(node.offset) ? Number(node.offset) : -1;
      const validFileRange = sizeBytes !== null && hasBytes(payloadBytes, offset, sizeBytes);
      if (!validFileRange) reasons.add("One or more ASAR file ranges exceed the archive payload or are invalid.");
      entries.push({ path, kind: "packed", sizeBytes, validFileRange });
    }
  }
  visit(files, "", 0);
  const fields = { headerBytes, payloadBytes, entries };
  return reasons.size ? partial(format, [...reasons].join(" "), fields) : observed(format, fields);
}
