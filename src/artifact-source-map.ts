import { inventoryLimit, labelLimit, observed, partial, unrecognized } from "./artifact-format.ts";

const format = "source-map";
const byteLimit = 8 * 1024 * 1024;
const depthLimit = 16;
const mappingLimit = 16_384;
const declarationLimit = 16_384;
const base64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const utf8 = new TextDecoder("utf-8", { fatal: true });

type JsonObject = Record<string, unknown>;
type Position = { line: number; column: number };
type Source = { source: string | null; hasEmbeddedContent: boolean; ignored: boolean };
type MapRecord = { sectionPath: number[]; offset: Position; file: string | null } & (
  { kind: "index" } |
  { kind: "regular"; sourceRoot: string | null; sources: Source[]; names: string[] }
);
type Mapping = {
  mapIndex: number;
  generatedLine: number;
  generatedColumn: number;
  sourceIndex: number | null;
  originalLine: number | null;
  originalColumn: number | null;
  nameIndex: number | null;
};

type Observation = {
  maps: MapRecord[];
  mappings: Mapping[];
  reasons: Set<string>;
  visitedMaps: number;
  declarations: number;
};

function jsonObject(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as JsonObject : null;
}

function index(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function label(value: unknown, reasons: Set<string>): value is string {
  if (typeof value !== "string") return false;
  if (Buffer.byteLength(value) <= labelLimit) return true;
  reasons.add("Source map label limit reached.");
  return false;
}

function optionalLabel(value: unknown, key: string, reasons: Set<string>) {
  if (value === undefined) return null;
  if (label(value, reasons)) return value;
  reasons.add("Invalid source map " + key + " label.");
  return null;
}

function compare(first: Position, second: Position) {
  return first.line - second.line || first.column - second.column;
}

function withOffset(offset: Position, line: number, column: number): Position | null {
  const position = {
    line: line + offset.line,
    column: column + (line === 0 ? offset.column : 0),
  };
  return index(position.line) && index(position.column) ? position : null;
}

// ECMA-426 §6. Decode with arithmetic to preserve the full unsigned 32-bit range.
function vlq(text: string, start: number) {
  let unsigned = 0;
  let place = 1;
  for (let end = start; end < text.length; end++) {
    const digit = base64.indexOf(text[end]);
    if (digit < 0) return null;
    const bits = digit % 32;
    unsigned += bits * place;
    if (unsigned >= 2 ** 32) return null;
    if (digit < 32) {
      const magnitude = Math.floor(unsigned / 2);
      const delta = unsigned % 2 === 0 ? magnitude : magnitude === 0 ? -(2 ** 31) : -magnitude;
      return { delta, end: end + 1 };
    }
    place = Math.min(place * 32, 2 ** 32);
  }
  return null;
}

// ECMA-426 §9.2. Only the generated column resets at a line separator.
function readMappings(text: string, mapIndex: number, map: Extract<MapRecord, { kind: "regular" }>, state: Observation) {
  let generatedLine = 0;
  let generatedColumn = 0;
  let sourceIndex = 0;
  let originalLine = 0;
  let originalColumn = 0;
  let nameIndex = 0;
  let next = 0;
  let lastPosition: Position | null = null;
  let reason: string | null = null;
  while (next < text.length) {
    if (text[next] === ";") {
      generatedLine++;
      generatedColumn = 0;
      next++;
      continue;
    }
    if (state.mappings.length === mappingLimit) {
      reason = "Source map mapping limit reached.";
      break;
    }
    const fields = [];
    while (next < text.length && text[next] !== "," && text[next] !== ";" && fields.length < 6) {
      const value = vlq(text, next);
      if (value === null) {
        reason = "Invalid or overflowing source map base64 VLQ.";
        break;
      }
      fields.push(value.delta);
      next = value.end;
    }
    if (reason !== null) break;
    if (fields.length !== 1 && fields.length !== 4 && fields.length !== 5) {
      reason = fields.length === 0 ? "Source map contains an empty segment." : "Invalid source map segment field count.";
      break;
    }
    generatedColumn += fields[0];
    const generated = index(generatedColumn) ? withOffset(map.offset, generatedLine, generatedColumn) : null;
    if (generated === null) {
      reason = "Invalid source map generated position.";
      break;
    }
    const mapping: Mapping = {
      mapIndex, generatedLine: generated.line, generatedColumn: generated.column,
      sourceIndex: null, originalLine: null, originalColumn: null, nameIndex: null,
    };
    if (fields.length > 1) {
      sourceIndex += fields[1];
      originalLine += fields[2];
      originalColumn += fields[3];
      if (sourceIndex < 0 || sourceIndex >= map.sources.length || originalLine < 0 || originalColumn < 0) {
        reason = "Invalid source map original position or source index.";
        break;
      }
      Object.assign(mapping, { sourceIndex, originalLine, originalColumn });
      if (fields.length === 5) {
        nameIndex += fields[4];
        if (nameIndex < 0 || nameIndex >= map.names.length) {
          reason = "Invalid source map name index.";
          break;
        }
        mapping.nameIndex = nameIndex;
      }
    }
    state.mappings.push(mapping);
    if (lastPosition === null || compare(generated, lastPosition) > 0) lastPosition = generated;
    if (text[next] === ",") {
      next++;
      if (next === text.length || text[next] === ";") {
        reason = "Source map contains an empty segment.";
        break;
      }
    }
  }
  if (reason !== null) state.reasons.add(reason);
  return lastPosition;
}

function readRegularMap(document: JsonObject, sectionPath: number[], offset: Position, file: string | null, state: Observation) {
  const { sources, sourcesContent = [], names = [], mappings } = document;
  const { reasons } = state;
  if (!Array.isArray(sources) || !Array.isArray(names) || typeof mappings !== "string") {
    reasons.add("Expected source map sources, names and mappings fields.");
    return null;
  }
  if (state.declarations + sources.length + names.length > declarationLimit) {
    reasons.add("Source map declaration limit reached.");
    return null;
  }
  state.declarations += sources.length + names.length;
  if (!sources.every((source) => source === null || label(source, reasons)) || !names.every((name) => label(name, reasons))) {
    reasons.add("Invalid source map source or name label.");
    return null;
  }

  const ignoreList = Object.hasOwn(document, "ignoreList") ? document.ignoreList : document.x_google_ignoreList;
  const ignored = new Set<number>();
  if (Array.isArray(ignoreList) && ignoreList.length <= declarationLimit) {
    for (const entry of ignoreList) {
      if (index(entry) && entry < sources.length) ignored.add(entry);
      else reasons.add("Invalid source map ignore-list index.");
    }
  } else if (ignoreList !== undefined) {
    reasons.add("Invalid or oversized source map ignore list.");
  }
  if (!Array.isArray(sourcesContent)) reasons.add("Invalid source map embedded source content list.");
  const sourceRecords = sources.map((source, sourceIndex) => {
    const content: unknown = Array.isArray(sourcesContent) ? sourcesContent[sourceIndex] : undefined;
    if (content !== undefined && content !== null && typeof content !== "string") {
      reasons.add("Invalid source map embedded source content.");
    }
    return { source, hasEmbeddedContent: typeof content === "string", ignored: ignored.has(sourceIndex) };
  });
  const map = { sectionPath, offset, file, kind: "regular" as const, sourceRoot: optionalLabel(document.sourceRoot, "sourceRoot", reasons),
    sources: sourceRecords, names };
  const mapIndex = state.maps.length;
  state.maps.push(map);
  return readMappings(mappings, mapIndex, map, state);
}

// ECMA-426 §10. Embedded index maps also occur in practice. Compose their offsets under the same rule.
function readMap(document: JsonObject, sectionPath: number[], offset: Position, file: string | null, state: Observation): Position | null {
  const { reasons } = state;
  if (!Object.hasOwn(document, "sections")) return readRegularMap(document, sectionPath, offset, file, state);
  if (!Array.isArray(document.sections)) {
    reasons.add("Expected a source map sections array.");
    return null;
  }
  state.maps.push({ sectionPath, offset, file, kind: "index" });
  let previousOffset: Position | null = null;
  let lastPosition: Position | null = null;
  for (const [sectionIndex, value] of document.sections.entries()) {
    if (state.visitedMaps === inventoryLimit) {
      reasons.add("Source map record limit reached.");
      break;
    }
    state.visitedMaps++;
    if (sectionPath.length === depthLimit) {
      reasons.add("Source map section depth limit reached.");
      break;
    }
    const section = jsonObject(value);
    const relative = jsonObject(section?.offset);
    const absolute = relative && index(relative.line) && index(relative.column)
      ? withOffset(offset, relative.line, relative.column) : null;
    if (section === null || absolute === null) {
      reasons.add("Invalid source map section offset.");
      continue;
    }
    if ((previousOffset !== null && compare(absolute, previousOffset) < 0) ||
        (lastPosition !== null && compare(absolute, lastPosition) <= 0)) {
      reasons.add("Source map sections are out of order or overlap.");
      continue;
    }
    previousOffset = absolute;
    if (Object.hasOwn(section, "url")) {
      reasons.add("Source map external sections are outside local inline coverage.");
      continue;
    }
    const child = jsonObject(section.map);
    if (child?.version !== 3) {
      reasons.add("Invalid or unsupported inline source map section.");
      continue;
    }
    const childFile = optionalLabel(child.file, "file", reasons);
    lastPosition = readMap(child, [...sectionPath, sectionIndex], absolute, childFile, state) ?? lastPosition;
  }
  return lastPosition;
}

export function observeSourceMap(bytes: Buffer) {
  if (bytes.length > byteLimit) return partial(format, "Source map byte limit reached before decoding.");
  let value: unknown;
  try {
    value = JSON.parse(utf8.decode(bytes));
  } catch {
    return unrecognized("Expected a UTF-8 JSON source map object.");
  }
  const document = jsonObject(value);
  if (document === null || !(Object.hasOwn(document, "mappings") || Object.hasOwn(document, "sections") ||
      (Object.hasOwn(document, "version") && Object.hasOwn(document, "sources")))) {
    return unrecognized("Expected Source Map V3 fields.");
  }
  if (document.version !== 3) return partial(format, "Unsupported source map version.");
  const state: Observation = { maps: [], mappings: [], reasons: new Set(), visitedMaps: 1, declarations: 0 };
  const file = optionalLabel(document.file, "file", state.reasons);
  readMap(document, [], { line: 0, column: 0 }, file, state);
  state.mappings.sort((a, b) => a.generatedLine - b.generatedLine || a.generatedColumn - b.generatedColumn);
  const fields = {
    version: 3, kind: Object.hasOwn(document, "sections") ? "index" : "regular", file,
    maps: state.maps, mappings: state.mappings,
  };
  return state.reasons.size > 0 ? partial(format, [...state.reasons].join(" "), fields) : observed(format, fields);
}
