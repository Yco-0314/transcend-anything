import { createHash } from "node:crypto";

export const stateFile = "state.json";
export const maxLegacyStateBytes = 8 * 1024 * 1024;
export const maxSnapshotBytes = 128 * 1024 * 1024;
export const maxSnapshotEntries = 65_536;
const maxMetadataBytes = 2 * 1024 * 1024;
const minPayloadBytes = 1024;
// A UTF-16 code unit requires at most six bytes in JSON, plus the outer quotes.
const maxInlineStringLength = Math.floor((minPayloadBytes - 3) / 6);
const pageSize = 16;
const contentFormat = "ta-improvement-content";
const contentVersion = 2;
const payloadPattern = /^[a-f0-9]{64}$/u;
const payloadFields = new Set(["artifact", "input", "output", "expected"]);

export type GitHash = "sha1" | "sha256";
type ObjectKind = "blob" | "tree";
export type GitObject = { kind: ObjectKind; bytes: Buffer };
type Files = Map<string, Buffer>;

type Fragment = { value: unknown } | { payload: string; bytes: number }
  | { fields: [string, Fragment][] } | { items: Fragment[] };
type Field = Fragment | { count: number };
type Snapshot = { fields: [string, Field][] } | { count: number } | { root: Fragment };

export function gitObjectId(hash: GitHash, kind: ObjectKind, bytes: Buffer) {
  return createHash(hash).update(`${kind} ${bytes.length}\0`).update(bytes).digest("hex");
}

function payloadId(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function recordWithoutSerializer(value: unknown): value is Record<string, unknown> {
  return plainRecord(value) && typeof value.toJSON !== "function";
}

function serializable(value: unknown) {
  return !["undefined", "function", "symbol"].includes(typeof value);
}

function budget() {
  let bytes = 0;
  let entries = 0;
  return (count: number, files = 0) => {
    bytes += count;
    entries += files;
    if (bytes > maxSnapshotBytes || entries > maxSnapshotEntries) {
      throw new Error("Improvement ledger exceeds the storage budget.");
    }
  };
}

function pagePath(section: number, first: number) {
  const page = first / pageSize;
  return `sections/${section}/${Math.floor(page / 128)}/${page % 128}/`;
}

function packSnapshot(state: unknown): Files {
  const files: Files = new Map();
  const count = budget();
  const ancestors = new Set<object>();
  // Reuse a serialization within this write only. Callers can mutate between writes.
  const serialized = new WeakMap<object, Buffer>();
  const payloadIds = new WeakMap<Buffer, string>();
  const write = (path: string, bytes: Buffer) => {
    if (!files.has(path)) {
      count(0, 1);
      files.set(path, bytes);
    }
  };
  const metadata = (path: string, value: unknown) => {
    const bytes = Buffer.from(JSON.stringify(value));
    if (bytes.length > maxMetadataBytes) throw new Error("Improvement ledger metadata exceeds the storage budget.");
    count(bytes.length);
    write(path, bytes);
  };
  function fragment(value: unknown, folder: string, depth: number, key?: string): Fragment {
    if (depth < 3 && (!key || !payloadFields.has(key))
        && (Array.isArray(value) || recordWithoutSerializer(value))) {
      if (ancestors.has(value)) throw new Error("Improvement ledger must be JSON.");
      ancestors.add(value);
      let packed: Fragment;
      if (Array.isArray(value)) {
        packed = { items: Array.from(value, (entry) => fragment(entry, folder, depth + 1)) };
      } else {
        packed = { fields: Object.entries(value).filter(([, field]) => serializable(field))
          .map(([name, field]) => [name, fragment(field, folder, depth + 1, name)]) };
      }
      ancestors.delete(value);
      return packed;
    }
    if (value === null || typeof value === "boolean" || typeof value === "number"
        || (typeof value === "string" && value.length <= maxInlineStringLength)) {
      return { value };
    }
    const identity = typeof value === "object" ? value : undefined;
    const bytes = (identity && serialized.get(identity)) ?? Buffer.from(JSON.stringify(value) ?? "null");
    if (identity) serialized.set(identity, bytes);
    if (bytes.length < minPayloadBytes) return { value: JSON.parse(bytes.toString("utf8")) };
    if (bytes.length > maxLegacyStateBytes) throw new Error("Improvement ledger payload exceeds the storage budget.");
    count(bytes.length);
    let payload = payloadIds.get(bytes);
    if (!payload) {
      payload = payloadId(bytes);
      payloadIds.set(bytes, payload);
    }
    write(`${folder}payloads/${payload}`, bytes);
    return { payload, bytes: bytes.length };
  }
  const section = (values: unknown[], index: number) => {
    if (values.length > maxSnapshotEntries) throw new Error("Improvement ledger exceeds the storage budget.");
    for (let first = 0; first < values.length; first += pageSize) {
      const folder = pagePath(index, first);
      const page = values.slice(first, first + pageSize);
      metadata(`${folder}records.json`, Array.from(page, (entry) => fragment(entry, folder, 0)));
    }
    return { count: values.length };
  };
  if (!serializable(state)) throw new Error("Improvement ledger must be JSON.");
  let snapshot: Snapshot;
  if (Array.isArray(state)) {
    snapshot = section(state, 0);
  } else if (recordWithoutSerializer(state)) {
    const fields = Object.entries(state).filter(([, value]) => serializable(value));
    snapshot = { fields: fields.map(([key, value], index) => [key, Array.isArray(value)
      ? section(value, index) : fragment(value, "", 0, key)]) };
  } else {
    snapshot = { root: fragment(state, "", 0) };
  }
  metadata(stateFile, { format: contentFormat, version: contentVersion, snapshot });
  return files;
}

type Directory = { children: Map<string, Directory | Buffer> };

export function prepareSnapshot(state: unknown, hash: GitHash) {
  const objects = new Map<string, GitObject>();
  const blobs = new WeakMap<Buffer, string>();
  const add = (kind: ObjectKind, bytes: Buffer) => {
    const previous = kind === "blob" && blobs.get(bytes);
    if (previous) return previous;
    const id = gitObjectId(hash, kind, bytes);
    if (!objects.has(id)) objects.set(id, { kind, bytes });
    if (kind === "blob") blobs.set(bytes, id);
    return id;
  };
  const files = packSnapshot(state);
  const root: Directory = { children: new Map() };
  for (const [path, bytes] of files) {
    const parts = path.split("/");
    let current = root;
    for (const part of parts.slice(0, -1)) {
      let child = current.children.get(part) as Directory | undefined;
      if (!child) {
        child = { children: new Map() };
        current.children.set(part, child);
      }
      current = child;
    }
    current.children.set(parts.at(-1)!, bytes);
  }
  const tree = (directory: Directory): string => {
    // Snapshot paths contain ASCII literals, decimal page indexes and hexadecimal hashes.
    const entries = [...directory.children].map(([name, node]) => ({ name, node, order: name + (Buffer.isBuffer(node) ? "" : "/") }));
    entries.sort((left, right) => left.order < right.order ? -1 : left.order > right.order ? 1 : 0);
    return add("tree", Buffer.concat(entries.flatMap(({ name, node }) => Buffer.isBuffer(node)
      ? [Buffer.from(`100644 ${name}\0`), Buffer.from(add("blob", node), "hex")]
      : [Buffer.from(`40000 ${name}\0`), Buffer.from(tree(node), "hex")])));
  };
  return { tree: tree(root), objects };
}

export function isPackedSnapshot(value: unknown) {
  return plainRecord(value) && value.format === contentFormat;
}

function invalid(): never {
  throw new Error("Invalid improvement ledger content manifest or payload.");
}

function exact(value: Record<string, unknown>, ...keys: string[]) {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function decode(bytes: Buffer): unknown {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

export function restoreSnapshot(manifest: unknown, files: Files) {
  const seen = new Set<string>([stateFile]);
  const payloadCache = new Map<string, { value: unknown; bytes: Buffer }>();
  const count = budget();
  count(0, files.size);
  function read(path: string) {
    const bytes = files.get(path);
    if (!bytes) return invalid();
    seen.add(path);
    return bytes;
  }
  function fields(value: unknown, decodeField: (field: unknown, index: number) => unknown) {
    if (!Array.isArray(value)) return invalid();
    const keys = new Set<string>();
    return Object.fromEntries(value.map((entry, index) => {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || keys.has(entry[0])) return invalid();
      keys.add(entry[0]);
      return [entry[0], decodeField(entry[1], index)];
    }));
  }
  function fragment(value: unknown, folder: string, depth: number): unknown {
    if (depth > 3 || !plainRecord(value)) return invalid();
    if (exact(value, "value")) return value.value;
    if (exact(value, "fields")) return fields(value.fields, (entry) => fragment(entry, folder, depth + 1));
    if (exact(value, "items") && Array.isArray(value.items)) {
      return value.items.map((entry) => fragment(entry, folder, depth + 1));
    }
    if (!exact(value, "payload", "bytes") || typeof value.payload !== "string" || !payloadPattern.test(value.payload)
        || typeof value.bytes !== "number" || !Number.isSafeInteger(value.bytes)
        || value.bytes < minPayloadBytes || value.bytes > maxLegacyStateBytes) return invalid();
    const data = read(`${folder}payloads/${value.payload}`);
    if (value.bytes !== data.length) return invalid();
    count(data.length);
    const cached = payloadCache.get(value.payload);
    if (cached?.bytes === data) return structuredClone(cached.value);
    if (payloadId(data) !== value.payload) return invalid();
    const decoded = decode(data);
    payloadCache.set(value.payload, { value: decoded, bytes: data });
    return decoded;
  }
  function section(length: unknown, index: number) {
    if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || length > maxSnapshotEntries) return invalid();
    const values: unknown[] = [];
    for (let first = 0; first < length; first += pageSize) {
      const folder = pagePath(index, first);
      const data = read(`${folder}records.json`);
      if (data.length > maxMetadataBytes) return invalid();
      count(data.length);
      const page = decode(data);
      if (!Array.isArray(page) || page.length !== Math.min(pageSize, length - first)) return invalid();
      values.push(...page.map((entry) => fragment(entry, folder, 0)));
    }
    return values;
  }
  const metadata = read(stateFile);
  if (metadata.length > maxMetadataBytes || !plainRecord(manifest) || !exact(manifest, "format", "version", "snapshot")
      || manifest.format !== contentFormat || manifest.version !== contentVersion || !plainRecord(manifest.snapshot)) return invalid();
  count(metadata.length);
  const { snapshot } = manifest;
  let value: unknown;
  if (exact(snapshot, "fields")) value = fields(snapshot.fields, (entry, index) => plainRecord(entry) && exact(entry, "count")
    ? section(entry.count, index) : fragment(entry, "", 0));
  else if (exact(snapshot, "count")) value = section(snapshot.count, 0);
  else if (exact(snapshot, "root")) value = fragment(snapshot.root, "", 0);
  else return invalid();
  if (seen.size !== files.size) return invalid();
  return value;
}
