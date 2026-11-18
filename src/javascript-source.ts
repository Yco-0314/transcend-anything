import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, opendirSync, readSync,
  realpathSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { EvidenceFacts, ObservedLink } from "./types.ts";
import type { FeedbackWindowSite } from "./javascript-window-sites.ts";
import { collectionEditKinds, type CollectionEditKind, type CollectionSourceEdit } from "./javascript-collection-edits.ts";
export { collectionEditKinds, type CollectionEditKind } from "./javascript-collection-edits.ts";

export const JAVASCRIPT_EVIDENCE_PROVIDER = "ta-javascript@1";

const limits = {
  fileBytes: 2 * 1024 * 1024,
  sourceBytes: 16 * 1024 * 1024,
  outputBytes: 32 * 1024 * 1024,
  files: 4_096,
  entries: 50_000,
  depth: 64,
  parseMs: 15_000,
};
const sourceExtensions = new Set([".js", ".mjs", ".cjs"]);
const skippedDirectories = new Set([".git", "node_modules"]);
const digest = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

interface FileIdentity {
  file: string;
  bytes: number;
  sha256: string;
}

interface SourceDocument {
  identity: FileIdentity;
  bytes: Buffer;
  source: string;
}

interface ObservationPacket {
  format: typeof JAVASCRIPT_EVIDENCE_PROVIDER;
  artifactSha256: string;
  files: FileIdentity[];
  facts: EvidenceFacts;
}

interface Occurrence extends Pick<ObservedLink, "kind" | "specifier" | "imported" | "exported"> {
  start: number;
  end: number;
}

function sourcePaths(root: string): string[] {
  const paths: string[] = [];
  const directories = [{ path: "", depth: 0 }];
  let entries = 0;
  while (directories.length > 0) {
    const { path, depth } = directories.pop()!;
    const dir = opendirSync(join(root, path));
    try {
      for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
        entries += 1;
        if (entries > limits.entries) throw new Error("JavaScript directory exceeds its entry budget.");
        const file = path ? `${path}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (skippedDirectories.has(entry.name)) continue;
          if (depth >= limits.depth) throw new Error(`JavaScript directory exceeds its depth budget: ${file}.`);
          directories.push({ path: file, depth: depth + 1 });
        } else if (sourceExtensions.has(extname(entry.name))) {
          if (!entry.isFile()) throw new Error(`Expected a regular file for JavaScript source: ${file}.`);
          if (!file.isWellFormed() || file.includes("\\")) throw new Error(`Invalid JavaScript source path: ${file}.`);
          paths.push(file);
          if (paths.length > limits.files) throw new Error("JavaScript directory exceeds its source file budget.");
        }
      }
    } finally {
      dir.closeSync();
    }
  }
  return paths.sort();
}

function readSource(root: string, file: string, remainingBytes: number): SourceDocument {
  const path = join(root, file);
  if (realpathSync(path) !== path) throw new Error(`Expected a regular file for JavaScript source: ${file}.`);
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes: Buffer;
  try {
    const initial = fstatSync(descriptor);
    if (!initial.isFile()) throw new Error(`Expected a regular file for JavaScript source: ${file}.`);
    if (initial.size > limits.fileBytes || initial.size > remainingBytes) {
      throw new Error(`JavaScript source exceeds its byte budget: ${file}.`);
    }
    const buffer = Buffer.alloc(initial.size + 1);
    let read = 0;
    while (read < buffer.length) {
      const count = readSync(descriptor, buffer, read, buffer.length - read, read);
      if (count === 0) break;
      read += count;
    }
    const final = fstatSync(descriptor);
    const resolved = lstatSync(path);
    if (read !== initial.size || final.mtimeMs !== initial.mtimeMs || final.ctimeMs !== initial.ctimeMs
      || resolved.ino !== initial.ino || resolved.dev !== initial.dev || realpathSync(path) !== path) {
      throw new Error(`JavaScript source changed during observation: ${file}.`);
    }
    bytes = buffer.subarray(0, read);
  } finally {
    closeSync(descriptor);
  }
  try {
    return { identity: { file, bytes: bytes.length, sha256: digest(bytes) }, bytes, source: decoder.decode(bytes) };
  } catch (cause) {
    throw new Error(`Invalid UTF-8 in JavaScript source: ${file}.`, { cause });
  }
}

function readSources(directory: string) {
  const root = realpathSync(directory);
  if (!lstatSync(root).isDirectory()) throw new Error("Expected a JavaScript directory.");
  let bytes = 0;
  const documents = sourcePaths(root).map((file) => {
    const document = readSource(root, file, limits.sourceBytes - bytes);
    bytes += document.identity.bytes;
    return document;
  });
  return { documents, bytes };
}

function runSyntaxProcess(args: string[], input: Buffer) {
  const options = { encoding: "utf8" as const, maxBuffer: limits.outputBytes, timeout: limits.parseMs, killSignal: "SIGKILL" as const,
    env: { ...process.env, NODE_OPTIONS: "" } };
  if (input.length <= 64 * 1024) return spawnSync(process.execPath, args, { ...options, input });

  // Large synchronous stdin pipes can stall on macOS. Keep an unnamed private file open as stdin.
  const directory = mkdtempSync(join(tmpdir(), "ta-syntax-"));
  try {
    const path = join(directory, "input");
    const fd = openSync(path, "wx+", 0o600);
    try {
      unlinkSync(path);
      let offset = 0;
      while (offset < input.length) {
        const written = writeSync(fd, input, offset, input.length - offset, offset);
        if (!written) throw new Error("Unable to write input for TA JavaScript syntax checking.");
        offset += written;
      }
      return spawnSync(process.execPath, args, { ...options, stdio: [fd, "pipe", "pipe"] });
    } finally {
      closeSync(fd);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function runSyntaxWorker(entrypoint: "observeSyntax" | "observeOperatorEdits" | "observeCollectionEdits" | "observeFeedbackWindowSites", input: unknown) {
  const extension = extname(fileURLToPath(import.meta.url));
  const syntaxWorker = new URL(`./javascript-syntax${extension}`, import.meta.url).href;
  const result = runSyntaxProcess([
    "--experimental-vm-modules", "--no-warnings", "--max-old-space-size=192", "--input-type=module", "--eval",
    `import { ${entrypoint} } from ${JSON.stringify(syntaxWorker)}; ${entrypoint}();`,
  ], Buffer.from(JSON.stringify(input)));
  if (result.error || result.status !== 0) {
    throw new Error("TA JavaScript syntax checking failed or exceeded its budget.", { cause: result.error });
  }
  const response = JSON.parse(result.stdout);
  if (response.error !== undefined) throw new Error(response.error);
  return response;
}

function parseSources(documents: SourceDocument[]): Occurrence[][] {
  if (documents.length === 0) return [];
  const input = documents.map(({ identity, source }) => ({ file: identity.file, source }));
  return runSyntaxWorker("observeSyntax", input).ranges;
}

export function proposedOperatorSources(source: string, budget: number): string[] {
  const { edits } = runSyntaxWorker("observeOperatorEdits", { source, budget }) as
    { edits: { start: number; end: number; replacement: string }[] };
  return edits.map(({ start, end, replacement }) => source.slice(0, start) + replacement + source.slice(end));
}

export function findFeedbackWindowSites(source: string): FeedbackWindowSite[] {
  if (!source.includes("slice") || Buffer.byteLength(source) > 256 * 1024) return [];
  return (runSyntaxWorker("observeFeedbackWindowSites", { source }) as { sites: FeedbackWindowSite[] }).sites;
}

export function proposedCollectionSources(source: string, budget = 10, order: readonly CollectionEditKind[] = []) {
  if (!Number.isInteger(budget) || budget < 1 || budget > 10) throw new Error("Invalid collection edit budget (1–10).");
  if (order.some((kind) => !collectionEditKinds.includes(kind))) throw new Error("Unknown collection edit kind.");
  if (!source.includes("slice") || Buffer.byteLength(source) > 256 * 1024) return [];
  const ranking = [...new Set([...order, ...collectionEditKinds])];
  const { edits } = runSyntaxWorker("observeCollectionEdits", { source, budget, order: ranking }) as { edits: CollectionSourceEdit[] };
  return edits.map(({ kind, start, end, replacement }) => ({ kind, source: source.slice(0, start) + replacement + source.slice(end) }));
}

function sourceLinks(document: SourceDocument, occurrences: Occurrence[]): ObservedLink[] {
  if (occurrences.length === 0) return [];
  const { identity, source } = document;
  const byteOffsets = new Uint32Array(source.length + 1);
  let characters = 0;
  let bytes = 0;
  for (const character of source) {
    characters += character.length;
    bytes += Buffer.byteLength(character);
    byteOffsets[characters] = bytes;
  }
  return occurrences.map(({ kind, specifier, imported, exported, start, end }) => ({
    kind, file: identity.file, specifier, imported, exported,
    evidence: { sha256: identity.sha256, byteStart: byteOffsets[start], byteEnd: byteOffsets[end] },
  }));
}

function evidenceId(artifactSha256: string, links: ObservedLink[]): string {
  return `ev_${digest(JSON.stringify([JAVASCRIPT_EVIDENCE_PROVIDER, artifactSha256, links]))}`;
}

export function observeJavaScript(directory: string) {
  const { documents, bytes } = readSources(directory);
  const ranges = parseSources(documents);
  const files = documents.map(({ identity }) => identity);
  const artifactSha256 = digest(JSON.stringify(files));
  const links = documents.flatMap((document, index) => sourceLinks(document, ranges[index]));
  const facts: EvidenceFacts = { provider: JAVASCRIPT_EVIDENCE_PROVIDER,
    sourceEvidenceId: evidenceId(artifactSha256, links), links };
  const packet: ObservationPacket = { format: JAVASCRIPT_EVIDENCE_PROVIDER, artifactSha256, files, facts };
  const raw = JSON.stringify(packet) + "\n";
  if (Buffer.byteLength(raw) > limits.outputBytes) throw new Error("TA JavaScript evidence exceeds its byte budget.");
  return { facts, raw, artifactSha256, bytes };
}

function characterBoundary(bytes: Buffer, offset: number): boolean {
  return offset === bytes.length || (bytes[offset] & 0xc0) !== 0x80;
}

function validLink(link: ObservedLink, sources: Map<string, SourceDocument>): boolean {
  const source = sources.get(link?.file);
  if (!source || !link.evidence || typeof link.evidence !== "object") return false;
  const { sha256, byteStart, byteEnd } = link.evidence;
  if (sha256 !== source.identity.sha256 || !Number.isSafeInteger(byteStart) || !Number.isSafeInteger(byteEnd)
    || byteStart < 0 || byteEnd <= byteStart || byteEnd > source.bytes.length
    || !characterBoundary(source.bytes, byteStart) || !characterBoundary(source.bytes, byteEnd)) return false;
  if (link.kind === "dynamic-import") {
    return (link.specifier === null || typeof link.specifier === "string") && link.imported === null && link.exported === null;
  }
  return typeof link.specifier === "string" && typeof link.imported === "string"
    && ((link.kind === "import" && link.exported === null) || (link.kind === "named-reexport" && typeof link.exported === "string"));
}

export function readTaEvidencePacket(raw: string): ObservationPacket {
  if (Buffer.byteLength(raw) > limits.outputBytes) throw new Error("TA JavaScript evidence exceeds its byte budget.");
  const packet = JSON.parse(raw) as ObservationPacket;
  if (packet?.format !== JAVASCRIPT_EVIDENCE_PROVIDER || !Array.isArray(packet.files)
    || packet.artifactSha256 !== digest(JSON.stringify(packet.files))
    || packet.facts?.provider !== JAVASCRIPT_EVIDENCE_PROVIDER || !Array.isArray(packet.facts.links)
    || packet.facts.sourceEvidenceId !== evidenceId(packet.artifactSha256, packet.facts.links)) {
    throw new Error("Invalid TA JavaScript evidence.");
  }
  return packet;
}

export function decodeTaEvidence(directory: string, raw: string): EvidenceFacts {
  const packet = readTaEvidencePacket(raw);
  const { documents } = readSources(directory);
  const identities = JSON.stringify(documents.map(({ identity }) => identity));
  if (JSON.stringify(packet.files) !== identities) {
    throw new Error("JavaScript source inventory does not match the retained TA evidence.");
  }
  const sources = new Map(documents.map((document) => [document.identity.file, document]));
  if (!packet.facts.links.every((link) => validLink(link, sources))) {
    throw new Error("Invalid source range or binding in TA JavaScript evidence.");
  }
  return packet.facts;
}
