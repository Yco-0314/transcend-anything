import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, opendir, realpath, rename, rm, writeFile, type FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { readArtifactCapture, nativeSectionsEvidenceLimit } from "./artifact-capture.ts";
import { readBounded } from "./local-archive.ts";
import { replayArtifactComparison } from "./artifact-comparison.ts";
import { validateRestoredWorkspace } from "./improvement-governance.ts";
import {
  digestImprovement, gitImprovementStore as git, improvementStoreRef, listImprovementObjects,
  maxImprovementBundleBytes, readImprovementStoreRef, readImprovementStoreState,
} from "./improvement-store.ts";
import { exportImprovementWorkspaceStore, importImprovementWorkspaceStore } from "./improvement-workspace-store.ts";

import { checkBackupQueries, queryArchiveLimits, queryArchivePattern, type QueryBackupFile } from "./improvement-query-backup.ts";
import { decodeUniqueJson } from "./workflow-notice-json.ts";

const magic = Buffer.from("TA workspace backup 1\n", "ascii");
const magic2 = Buffer.from("TA workspace backup 2\n", "ascii");
const backupLimit = 256 * 1024 * 1024;
const metadataLimit = 1024 * 1024;
const maxArchives = 512;
const maxLedgers = 256;
const bundleName = "workspace.bundle";
const digestPattern = /^[a-f0-9]{64}$/u;
const objectPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const capturePattern = /^artifact-capture-[A-Za-z0-9]{6}$/u;
const comparisonPattern = /^artifact-comparison-[A-Za-z0-9]{6}$/u;

type Entry = { path: string; bytes: number; sha256: string };
type Header = { version: 1 | 2; ledgers: Record<string, string>; entries: Entry[] };
type FileLimits = Readonly<Record<string, number>>;

const captureLimits: FileLimits = {
  "capture.json": 64 * 1024, "capture.sha256": 65, "evidence.json": 64 * 1024 * 1024,
};
const comparisonLimits: FileLimits = {
  "capture/capture.json": captureLimits["capture.json"],
  "capture/capture.sha256": captureLimits["capture.sha256"],
  "capture/evidence.json": nativeSectionsEvidenceLimit,
  "claims.json": 64 * 1024, "projection.json": nativeSectionsEvidenceLimit, "report.json": 1024 * 1024,
};

function limitsFor(name: string) {
  if (capturePattern.test(name)) return captureLimits;
  if (comparisonPattern.test(name)) return comparisonLimits;
  if (queryArchivePattern.test(name)) return queryArchiveLimits;
}

function archivePath(directory: string, path: string) {
  return join(directory, ...path.split("/"));
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function exists(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function requireDirectory(path: string) {
  if (!(await lstat(path)).isDirectory()) throw new Error("Backup paths must use real directories.");
}

async function syncDirectory(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function verifyArchive(directory: string, name: string) {
  await requireDirectory(directory);
  if (queryArchivePattern.test(name)) return; // Query binding is checked once its bundled Git objects are available.
  if (comparisonPattern.test(name)) {
    await requireDirectory(join(directory, "capture"));
    await replayArtifactComparison(directory);
  } else {
    await readArtifactCapture(directory);
  }
}

async function archiveNames(workspace: string) {
  const runs = join(workspace, "runs");
  const info = await exists(runs);
  if (info === undefined) return [];
  if (!info.isDirectory()) throw new Error("The workspace runs path must be a real directory.");
  const names: string[] = [];
  for await (const entry of await opendir(runs)) {
    if (!limitsFor(entry.name)) continue;
    if (!entry.isDirectory()) throw new Error("Backup captures must use real directories.");
    names.push(entry.name);
    if (names.length > maxArchives) throw new Error("The backup exceeds its artifact archive count limit.");
  }
  return names.sort();
}

function parseHeader(raw: Buffer, fileSize: number, version: Header["version"]) {
  const value = decodeUniqueJson(raw, "backup manifest");
  if (!record(value) || Object.keys(value).length !== 3 || value.version !== version || !record(value.ledgers)
      || Object.keys(value.ledgers).length > maxLedgers || !Array.isArray(value.entries)
      || !value.entries.length || value.entries.length > maxArchives * 6 + 1) throw new Error("Invalid backup manifest.");
  for (const [name, id] of Object.entries(value.ledgers)) {
    improvementStoreRef(name);
    if (typeof id !== "string" || !objectPattern.test(id)) throw new Error("Invalid backup Git ledger identity.");
  }
  const archives = new Map<string, Map<string, Entry>>();
  const names = new Set<string>();
  let total = magic.length + 4 + raw.length;
  let bundle: Entry | undefined;
  for (const entry of value.entries) {
    if (!record(entry) || Object.keys(entry).length !== 3 || typeof entry.path !== "string"
        || typeof entry.sha256 !== "string" || !digestPattern.test(entry.sha256)
        || typeof entry.bytes !== "number" || !Number.isSafeInteger(entry.bytes) || entry.bytes < 1) {
      throw new Error("Invalid backup entry.");
    }
    const file = entry as Entry;
    total += file.bytes;
    if (file.path === bundleName) {
      if (bundle || file.bytes > maxImprovementBundleBytes) throw new Error("Invalid backup Git bundle.");
      bundle = file;
      continue;
    }
    const [kind, name, ...tail] = file.path.split("/");
    const relative = tail.join("/");
    const limits = limitsFor(name);
    if (kind !== "runs" || !limits || (version === 1 && queryArchivePattern.test(name)) || !Object.hasOwn(limits, relative) || file.bytes > limits[relative]) {
      throw new Error("Invalid backup artifact path or size.");
    }
    let files = archives.get(name);
    if (!files) {
      if (names.has(name.toLowerCase()) || archives.size === maxArchives) throw new Error("Invalid or repeated backup archive name.");
      names.add(name.toLowerCase());
      files = new Map();
      archives.set(name, files);
    }
    if (files.has(relative)) throw new Error("Repeated backup artifact path.");
    files.set(relative, file);
  }
  if ((Object.keys(value.ledgers).length > 0) !== Boolean(bundle) || total !== fileSize || total > backupLimit
      || [...archives].some(([name, files]) => Object.keys(limitsFor(name)!).some(relative =>
        !(queryArchivePattern.test(name) && relative === "sample.json") && !files.has(relative)))) {
    throw new Error("Incomplete backup or inconsistent backup size.");
  }
  return { header: value as Header, archives, bundle };
}

export async function exportImprovementBackup(workspace: string, path: string) {
  const root = await realpath(workspace);
  const output = resolve(path);
  const staging = await mkdtemp(join(dirname(output), ".ta-backup-export-"));
  try {
    let states: ReadonlyMap<string, unknown> = new Map();
    const ledgers = (await listImprovementObjects(root)).length
      ? await exportImprovementWorkspaceStore(root, join(staging, bundleName), captured => {
        validateRestoredWorkspace(captured);
        states = captured;
      }) : undefined;
    const header: Header = { version: 1, ledgers: ledgers?.ledgers ?? {}, entries: [] };
    let size = 0;
    if (ledgers) {
      header.entries.push({ path: bundleName, bytes: ledgers.bytes, sha256: ledgers.sha256 });
      size = ledgers.bytes;
    }
    const names = await archiveNames(root);
    if (names.some(name => queryArchivePattern.test(name))) header.version = 2;
    for (const name of names) {
      const source = join(root, "runs", name);
      await requireDirectory(source);
      if (comparisonPattern.test(name)) await requireDirectory(join(source, "capture"));
      for (const [relative, limit] of Object.entries(limitsFor(name)!)) {
        const path = "runs/" + name + "/" + relative;
        if (queryArchivePattern.test(name) && relative === "sample.json" && !await exists(join(source, relative))) continue;
        const bytes = await readBounded(archivePath(source, relative), limit);
        size += bytes.length;
        if (size > backupLimit) throw new Error("The backup exceeds its byte limit.");
        const destination = archivePath(staging, path);
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
        await writeFile(destination, bytes, { flag: "wx", mode: 0o600 });
        header.entries.push({ path, bytes: bytes.length, sha256: digestImprovement(bytes) });
      }
      await verifyArchive(join(staging, "runs", name), name);
    }
    if (!header.entries.length) throw new Error("There are no improvement ledgers or sealed artifacts to back up.");
    const metadata = Buffer.from(JSON.stringify(header));
    const bytes = magic.length + 4 + metadata.length + size;
    if (metadata.length > metadataLimit || bytes > backupLimit) throw new Error("The backup exceeds its byte limit.");
    const { archives } = parseHeader(metadata, bytes, header.version);
    const coverage = await checkBackupQueries(root, staging, header.ledgers, states, queryFiles(archives), false);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(metadata.length);
    const hash = createHash("sha256");
    const pending = join(staging, "backup");
    const file = await open(pending, "wx", 0o600);
    try {
      async function append(data: Buffer) {
        await file.writeFile(data);
        hash.update(data);
      }
      await append(header.version === 1 ? magic : magic2);
      await append(length);
      await append(metadata);
      for (const entry of header.entries) await append(await readBounded(archivePath(staging, entry.path), entry.bytes));
      await file.sync();
    } finally {
      await file.close();
    }
    await link(pending, output);
    await syncDirectory(dirname(output));
    return { path: output, sha256: hash.digest("hex"), bytes, ledgers: header.ledgers, archives: names, ...coverage };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function readExactly(file: FileHandle, length: number, position: number) {
  const bytes = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const result = await file.read(bytes, offset, length - offset, position + offset);
    if (!result.bytesRead) throw new Error("The backup is truncated.");
    offset += result.bytesRead;
  }
  return bytes;
}

async function extractBackup(path: string, staging: string, expectedDigest: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > backupLimit) throw new Error("Invalid regular backup file or byte limit exceeded.");
    let offset = 0;
    const hash = createHash("sha256");
    async function read(length: number) {
      const bytes = await readExactly(file, length, offset);
      offset += length;
      hash.update(bytes);
      return bytes;
    }
    const format = await read(magic.length);
    const version = format.equals(magic) ? 1 : format.equals(magic2) ? 2 : undefined;
    if (!version) throw new Error("Unknown improvement backup format.");
    const size = (await read(4)).readUInt32BE();
    if (!size || size > metadataLimit) throw new Error("The backup manifest exceeds its byte limit.");
    const inventory = parseHeader(await read(size), stat.size, version);
    for (const entry of inventory.header.entries) {
      const bytes = await read(entry.bytes);
      if (digestImprovement(bytes) !== entry.sha256) throw new Error("Backup entry SHA-256 does not match.");
      const destination = archivePath(staging, entry.path);
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      await writeFile(destination, bytes, { flag: "wx", mode: 0o600, flush: true });
    }
    if (hash.digest("hex") !== expectedDigest || (await file.stat()).size !== offset) {
      throw new Error("The trusted improvement backup SHA-256 does not match.");
    }
    for (const name of inventory.archives.keys()) await verifyArchive(join(staging, "runs", name), name);
    return inventory;
  } finally {
    await file.close();
  }
}

async function installedExactly(workspace: string, expected: Header["ledgers"]) {
  const actual = await listImprovementObjects(workspace);
  if (!actual.length) return false;
  if (actual.length !== Object.keys(expected).length || !actual.every((name) => Object.hasOwn(expected, name))) {
    throw new Error("Backup restore requires an empty improvement namespace or the exact restored refs.");
  }
  for (const name of actual) {
    if (await readImprovementStoreRef(workspace, improvementStoreRef(name)) !== expected[name]) {
      throw new Error("Backup restore conflicts with existing improvement refs.");
    }
  }
  return true;
}

async function verifyBundleHeads(workspace: string, path: string, expected: Header["ledgers"]) {
  const heads = (await git(workspace, ["bundle", "list-heads", path])).trim().split("\n");
  if (heads.length !== Object.keys(expected).length
      || new Set(heads).size !== heads.length
      || !Object.entries(expected).every(([name, id]) => heads.includes(id + " " + improvementStoreRef(name)))) {
    throw new Error("Backup bundle refs differ from its manifest.");
  }
}

async function verifyDestination(directory: string, files: Map<string, Entry>, name: string) {
  await requireDirectory(directory);
  if (comparisonPattern.test(name)) await requireDirectory(join(directory, "capture"));
  if (queryArchivePattern.test(name) && !files.has("sample.json") && await exists(join(directory, "sample.json"))) {
    throw new Error("Backup restore conflicts with an unexpected query sample.");
  }
  for (const [relative, entry] of files) {
    const data = await readBounded(archivePath(directory, relative), entry.bytes);
    if (data.length !== entry.bytes || digestImprovement(data) !== entry.sha256) {
      throw new Error("Backup restore conflicts with an existing archive.");
    }
  }
}

function queryFiles(archives: Map<string, Map<string, Entry>>): QueryBackupFile[] {
  return [...archives].filter(([name]) => queryArchivePattern.test(name))
    .map(([name, files]) => ({ name, sha256: files.get("receipt.json")!.sha256, sample: files.has("sample.json") }));
}

async function publishArchives(root: string, staging: string, archives: Map<string, Map<string, Entry>>) {
  const runs = join(root, "runs");
  const pending: string[] = [];
  if (archives.size) {
    if (await exists(runs)) await requireDirectory(runs);
    for (const [name, files] of archives) {
      const destination = join(runs, name);
      if (await exists(destination)) await verifyDestination(destination, files, name);
      else pending.push(name);
    }
    await mkdir(runs, { recursive: true, mode: 0o700 });
    await requireDirectory(runs);
    for (const name of pending) {
      const source = join(staging, "runs", name);
      const destination = join(runs, name);
      if (comparisonPattern.test(name)) await syncDirectory(join(source, "capture"));
      await syncDirectory(source);
      try {
        await rename(source, destination);
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        await verifyDestination(destination, archives.get(name)!, name);
      }
    }
    await syncDirectory(runs);
    await syncDirectory(root);
  }
}

export async function importImprovementBackup(workspace: string, path: string, expectedDigest: string) {
  if (typeof expectedDigest !== "string" || !digestPattern.test(expectedDigest)) {
    throw new Error("The backup's trusted SHA-256 is required.");
  }
  const root = await realpath(workspace);
  const staging = await mkdtemp(join(root, ".ta-backup-restore-"));
  try {
    const { header, archives, bundle } = await extractBackup(resolve(path), staging, expectedDigest);
    const alreadyInstalled = await installedExactly(root, header.ledgers);
    const bundlePath = join(staging, bundleName);
    if (bundle) await verifyBundleHeads(root, bundlePath, header.ledgers);
    const files = queryFiles(archives);
    let coverage: Awaited<ReturnType<typeof checkBackupQueries>>;
    let validating = false;
    // Preserve v1's publish-before-fetch recovery contract. In v2 the query proofs need the fetched Git objects.
    if (header.version === 1) await publishArchives(root, staging, archives);
    async function validateAndPublish(states: ReadonlyMap<string, unknown>) {
      validating = true;
      validateRestoredWorkspace(states);
      const result = await checkBackupQueries(root, staging, header.ledgers, states, files, header.version === 1);
      if (header.version === 2) await publishArchives(root, staging, archives);
      coverage = result;
    }
    async function fromInstalled() {
      const states = new Map<string, unknown>();
      for (const [name, commit] of Object.entries(header.ledgers)) states.set(name, await readImprovementStoreState(root, commit));
      await validateAndPublish(states);
    }
    if (bundle && !alreadyInstalled) {
      try {
        await importImprovementWorkspaceStore(root, bundlePath, bundle.sha256, validateAndPublish);
      } catch (error) {
        if ((validating && !coverage) || !await installedExactly(root, header.ledgers)) throw error;
        // A concurrent restore can win before this importer fetches. Its success must not bypass our proof checks.
        if (!coverage) await fromInstalled();
      }
    } else await fromInstalled();
    return { sha256: expectedDigest, ledgers: header.ledgers, archives: [...archives.keys()], ...coverage! };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
