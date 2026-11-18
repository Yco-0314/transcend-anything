import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { link, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import {
  gitObjectId, isPackedSnapshot, maxLegacyStateBytes, maxSnapshotBytes, maxSnapshotEntries,
  prepareSnapshot, restoreSnapshot, stateFile, type GitHash, type GitObject,
} from "./improvement-store-content.ts";

const exec = promisify(execFile);
const maxBundleBytes = 96 * 1024 * 1024;
const maxInventoryBytes = maxSnapshotEntries * 192;
const hex = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const refPrefix = "refs/ta/improvement/";
const snapshotPath = /^(?:state\.json|(?:sections\/\d+\/\d+\/\d+\/)?payloads\/[a-f0-9]{64}|sections\/\d+\/\d+\/\d+\/records\.json)$/u;

export const encodeImprovement = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
export const digestImprovement = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

async function gitBytes(workspace: string, args: string[], input?: string, maxBuffer = maxLegacyStateBytes + 1024) {
  const env = { ...process.env, LC_ALL: "C", GIT_NO_REPLACE_OBJECTS: "1", GIT_CEILING_DIRECTORIES: dirname(workspace) };
  for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_INDEX_FILE", "GIT_QUARANTINE_PATH"]) delete env[key];
  const invocation = exec("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: workspace, env,
    encoding: "buffer", timeout: 30_000, maxBuffer,
  });
  invocation.child.stdin?.on("error", () => {});
  invocation.child.stdin?.end(input);
  return (await invocation).stdout;
}

async function git(workspace: string, args: string[], input?: string) {
  try {
    return (await gitBytes(workspace, args, input)).toString("utf8");
  } catch (error) {
    if (error && typeof error === "object" && "stderr" in error && Buffer.isBuffer(error.stderr)) {
      error.stderr = error.stderr.toString("utf8");
    }
    throw error;
  }
}

function refFor(objectId: string) {
  if (!/^[a-z][a-z0-9-]{0,62}$/u.test(objectId) || ["constructor", "prototype"].includes(objectId)) {
    throw new Error("Invalid improvement object ID. Use lower-case letters, digits and hyphens.");
  }
  return `${refPrefix}${objectId}`;
}

function gitId(value: string): string {
  const id = value.trim();
  if (!hex.test(id)) throw new Error("Invalid improvement ledger Git identity.");
  return id;
}

async function readRef(workspace: string, ref: string) {
  try {
    return gitId(await git(workspace, ["rev-parse", "--verify", "--quiet", ref]));
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === 1
        && "stderr" in error && error.stderr === "") return undefined;
    throw error;
  }
}

async function readState(workspace: string, id: string): Promise<unknown> {
  id = gitId(id);
  const bytes = await gitBytes(workspace, ["cat-file", "blob", `${id}:${stateFile}`]);
  if (bytes.length > maxLegacyStateBytes) throw new Error("Improvement ledger exceeds the storage budget.");
  const state: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!isPackedSnapshot(state)) return state;
  const hash = id.length === 40 ? "sha1" : "sha256";
  const fileIds = new Map<string, string>();
  const listing = (await gitBytes(workspace, ["ls-tree", "-r", "-z", id], undefined, maxInventoryBytes))
    .toString("utf8").split("\0");
  for (const entry of listing.slice(0, -1)) {
    const match = /^100644 blob ([a-f0-9]+)\t(.+)$/u.exec(entry);
    if (!match || match[1].length !== id.length || !snapshotPath.test(match[2]) || fileIds.has(match[2])) {
      throw new Error("Invalid improvement ledger content tree.");
    }
    fileIds.set(match[2], match[1]);
  }
  if (listing.at(-1) !== "" || fileIds.get(stateFile) !== gitObjectId(hash, "blob", bytes)
      || fileIds.size > maxSnapshotEntries) throw new Error("Invalid improvement ledger content tree.");
  const objects = new Map<string, Buffer>([[fileIds.get(stateFile)!, bytes]]);
  const pending = [...new Set(fileIds.values())].filter((oid) => !objects.has(oid));
  if (pending.length) {
    const batch = await gitBytes(workspace, ["cat-file", "--batch", "--buffer"], pending.join("\n") + "\n",
      maxSnapshotBytes + maxSnapshotEntries * (id.length + 20));
    let offset = 0;
    for (const oid of pending) {
      const end = batch.indexOf(10, offset);
      const header = end < 0 ? [] : batch.toString("ascii", offset, end).split(" ");
      const length = /^\d+$/u.test(header[2] ?? "") ? Number(header[2]) : -1;
      if (header.length !== 3 || header[0] !== oid || header[1] !== "blob" || length < 0
          || length > maxLegacyStateBytes || batch[end + length + 1] !== 10) {
        throw new Error("Invalid improvement ledger content blob.");
      }
      const content = batch.subarray(end + 1, end + 1 + length);
      if (gitObjectId(hash, "blob", content) !== oid) throw new Error("Invalid improvement ledger content blob.");
      objects.set(oid, content);
      offset = end + length + 2;
    }
    if (offset !== batch.length) throw new Error("Invalid improvement ledger content blob.");
  }
  const files = new Map([...fileIds].map(([path, oid]) => [path, objects.get(oid)!]));
  return restoreSnapshot(state, files);
}

export async function readImprovementStore(workspace: string, objectId: string) {
  const id = await readRef(workspace, refFor(objectId));
  return id === undefined ? undefined : { id, state: await readState(workspace, id) };
}

export async function listImprovementObjects(workspace: string): Promise<string[]> {
  const refs = await git(workspace, ["for-each-ref", "--format=%(refname)", refPrefix]);
  return refs.split("\n").filter(Boolean).map((ref) => {
    const objectId = ref.slice(refPrefix.length);
    if (refFor(objectId) !== ref) throw new Error("Invalid improvement ledger reference.");
    return objectId;
  });
}

async function updateRefs(workspace: string, rows: string[]) {
  try {
    await git(workspace, ["update-ref", "--stdin"], ["start", ...rows, "prepare", "commit", ""].join("\n"));
  } catch (cause) {
    throw new Error("The improvement ledger changed. Recheck the current state before retrying.", { cause });
  }
}

export {
  git as gitImprovementStore, refFor as improvementStoreRef, readRef as readImprovementStoreRef,
  readState as readImprovementStoreState, updateRefs as updateImprovementStoreRefs,
  maxBundleBytes as maxImprovementBundleBytes,
};

async function activate(workspace: string, ref: string, id: string) {
  await updateRefs(workspace, ["option no-deref", `create ${ref} ${id}`]);
}

async function writeGitObjects(workspace: string, objects: Map<string, GitObject>) {
  const ids = [...objects.keys()];
  const found = (await gitBytes(workspace, ["cat-file", "--batch-check=%(objectname) %(objecttype)", "--buffer"],
    ids.join("\n") + "\n", maxInventoryBytes)).toString("utf8").trimEnd().split("\n");
  if (found.length !== ids.length) throw new Error("Git returned an incomplete improvement object inventory.");
  const missing = { blob: [] as [string, Buffer][], tree: [] as [string, Buffer][] };
  for (const [index, id] of ids.entries()) {
    const { kind, bytes } = objects.get(id)!;
    if (found[index] === `${id} missing`) missing[kind].push([id, bytes]);
    else if (found[index] !== `${id} ${kind}`) throw new Error("Invalid Git improvement object identity.");
  }
  if (missing.blob.length === 0 && missing.tree.length === 0) return;
  const staging = await mkdtemp(join(tmpdir(), "ta-improvement-objects-"));
  try {
    if (/[\r\n]/u.test(staging)) throw new Error("Invalid temporary directory for improvement content.");
    for (const kind of ["blob", "tree"] as const) {
      if (!missing[kind].length) continue;
      const paths: string[] = [];
      for (let i = 0; i < missing[kind].length; i += 32) {
        const pending = missing[kind].slice(i, i + 32);
        paths.push(...await Promise.all(pending.map(async ([id, bytes]) => {
          const path = join(staging, id);
          await writeFile(path, bytes, { flag: "wx" });
          return path;
        })));
      }
      const written = (await gitBytes(workspace, ["hash-object", "-w", "--no-filters", "-t", kind, "--stdin-paths"],
        paths.join("\n") + "\n", maxInventoryBytes)).toString("utf8").trimEnd().split("\n");
      if (written.length !== missing[kind].length || missing[kind].some(([id], index) => written[index] !== id)) {
        throw new Error("Git wrote an unexpected improvement object identity.");
      }
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function stageImprovementStore(workspace: string, objectId: string, state: unknown, hash: GitHash, previous?: string) {
  const { tree, objects } = prepareSnapshot(state, hash);
  await writeGitObjects(workspace, objects);
  const identity = ["-c", "user.name=TA Improvement", "-c", "user.email=ta-improvement@localhost",
    "-c", "commit.gpgSign=false", "commit-tree", tree];
  if (previous !== undefined) identity.push("-p", gitId(previous));
  return gitId(await git(workspace, [...identity, "-m", `TA improvement ledger ${objectId}`]));
}

type StoreUpdate = { objectId: string; state: unknown; previous?: string };
type StoreVerification = { objectId: string; previous: string };

export async function writeImprovementStores(
  workspace: string, updates: StoreUpdate[], verifies: StoreVerification[] = [],
): Promise<Record<string, string>> {
  const refs = new Set<string>();
  for (const { objectId, previous } of [...updates, ...verifies]) {
    const ref = refFor(objectId);
    if (refs.has(ref)) throw new Error("Duplicate improvement object in a ledger transaction.");
    refs.add(ref);
    if (previous !== undefined && previous !== gitId(previous)) throw new Error("Invalid improvement ledger Git identity.");
  }
  const rows = verifies.flatMap(({ objectId, previous }) => ["option no-deref", `verify ${refFor(objectId)} ${previous}`]);
  const results: [string, string][] = [];
  const hash = updates.length ? (await git(workspace, ["rev-parse", "--show-object-format"])).trim() : undefined;
  if (updates.length && hash !== "sha1" && hash !== "sha256") throw new Error("Unsupported Git improvement object format.");
  for (const { objectId, state, previous } of updates) {
    const id = await stageImprovementStore(workspace, objectId, state, hash as GitHash, previous);
    const ref = refFor(objectId);
    results.push([objectId, id]);
    rows.push("option no-deref", previous === undefined ? `create ${ref} ${id}` : `update ${ref} ${id} ${previous}`);
  }
  if (rows.length > 0) await updateRefs(workspace, rows);
  return Object.fromEntries(results);
}

export async function writeImprovementStore(workspace: string, objectId: string, state: unknown, previous?: string) {
  return (await writeImprovementStores(workspace, [{ objectId, state, previous }]))[objectId];
}

export async function exportImprovementStore(workspace: string, objectId: string, outputPath: string) {
  const ref = refFor(objectId);
  const output = resolve(outputPath);
  const staging = await mkdtemp(join(dirname(output), ".ta-improvement-export-"));
  try {
    const snapshot = join(staging, "ledger.bundle");
    await git(workspace, ["bundle", "create", snapshot, ref]);
    if ((await stat(snapshot)).size > maxBundleBytes) throw new Error("Improvement bundle exceeds the export budget.");
    const bytes = await readFile(snapshot);
    if (bytes.length > maxBundleBytes) throw new Error("Improvement bundle exceeds the export budget.");
    const header = (await git(workspace, ["bundle", "list-heads", snapshot])).trim().split(/\s+/u);
    if (header.length !== 2 || header[1] !== ref) throw new Error("Invalid improvement bundle reference.");
    const id = gitId(header[0]);
    await link(snapshot, output);
    return { objectId, ledgerId: id, path: output, sha256: digestImprovement(bytes), bytes: bytes.length };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function importImprovementStore(
  workspace: string, objectId: string, inputPath: string, expectedDigest: string,
  validate: (state: unknown) => void,
) {
  const ref = refFor(objectId);
  if (!/^[a-f0-9]{64}$/u.test(expectedDigest)) throw new Error("An expected improvement bundle SHA-256 is required.");
  if (await readRef(workspace, ref)) throw new Error("This improvement object is already initialized.");
  const input = resolve(inputPath);
  if ((await stat(input)).size > maxBundleBytes) throw new Error("Improvement bundle size or SHA-256 does not match.");
  const bytes = await readFile(input);
  if (bytes.length > maxBundleBytes || digestImprovement(bytes) !== expectedDigest) {
    throw new Error("Improvement bundle size or SHA-256 does not match.");
  }
  const staging = await mkdtemp(join(tmpdir(), "ta-improvement-import-"));
  const incoming = `refs/ta/improvement-incoming/${randomUUID()}`;
  let fetched: string | undefined;
  try {
    const snapshot = join(staging, "ledger.bundle");
    await writeFile(snapshot, bytes, { flag: "wx" });
    const header = (await git(workspace, ["bundle", "list-heads", snapshot])).trim().split(/\s+/u);
    if (header.length !== 2 || header[1] !== ref) throw new Error("Improvement bundle belongs to a different object.");
    const id = gitId(header[0]);
    await git(workspace, ["-c", "fetch.fsckObjects=true",
      "fetch", "--no-tags", "--no-auto-maintenance", "--no-write-fetch-head", snapshot, `${ref}:${incoming}`]);
    fetched = await readRef(workspace, incoming);
    if (fetched !== id) throw new Error("Fetched improvement bundle does not match its advertised identity.");
    const state = await readState(workspace, id);
    validate(state);
    await activate(workspace, ref, id);
    return { objectId, ledgerId: id, state };
  } finally {
    try {
      if (fetched !== undefined) await git(workspace, ["update-ref", "-d", incoming, fetched]);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
}
