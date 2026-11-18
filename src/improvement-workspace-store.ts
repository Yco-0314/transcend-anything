import { randomUUID } from "node:crypto";
import { link, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  digestImprovement, gitImprovementStore as git, improvementStoreRef, listImprovementObjects,
  maxImprovementBundleBytes, readImprovementStoreState, updateImprovementStoreRefs,
} from "./improvement-store.ts";

const prefix = "refs/ta/improvement/";
const maxObjects = 256;

async function bundleHeads(workspace: string, path: string) {
  const rows = (await git(workspace, ["bundle", "list-heads", path])).trim().split("\n");
  if (rows.length > maxObjects) throw new Error("Improvement workspace bundle contains too many objects.");
  const heads = new Map<string, string>();
  for (const row of rows) {
    const [commit, ref, extra] = row.split(" ");
    const objectId = ref?.startsWith(prefix) ? ref.slice(prefix.length) : "";
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(commit) || extra !== undefined
        || !objectId || improvementStoreRef(objectId) !== ref || heads.has(objectId)) {
      throw new Error("Improvement workspace bundle contains an invalid or foreign reference.");
    }
    heads.set(objectId, commit);
  }
  return heads;
}

async function boundedBundle(path: string) {
  if ((await stat(path)).size > maxImprovementBundleBytes) throw new Error("Improvement workspace bundle exceeds its byte limit.");
  const data = await readFile(path);
  if (data.length > maxImprovementBundleBytes) throw new Error("Improvement workspace bundle exceeds its byte limit.");
  return data;
}

export async function exportImprovementWorkspaceStore(workspace: string, path: string,
  validate: (states: ReadonlyMap<string, unknown>) => void,
) {
  const output = resolve(path);
  const scratch = await mkdtemp(join(dirname(output), ".ta-workspace-export-"));
  try {
    const bundle = join(scratch, "workspace.bundle");
    // Git resolves the ref list once and retains the exact objects reachable from those refs.
    await git(workspace, ["bundle", "create", bundle, `--glob=${prefix}*`]);
    const heads = await bundleHeads(workspace, bundle);
    const states = new Map<string, unknown>();
    for (const [id, commit] of heads) states.set(id, await readImprovementStoreState(workspace, commit));
    validate(states);
    const bytes = await boundedBundle(bundle);
    await link(bundle, output);
    return { path: output, sha256: digestImprovement(bytes), bytes: bytes.length, ledgers: Object.fromEntries(heads) };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function importImprovementWorkspaceStore(workspace: string, path: string, expectedDigest: string,
  validate: (states: ReadonlyMap<string, unknown>) => void | Promise<void>,
) {
  if (!/^[a-f0-9]{64}$/u.test(expectedDigest)) throw new Error("The workspace bundle's trusted SHA-256 is required.");
  if ((await listImprovementObjects(workspace)).length) throw new Error("Workspace restore requires an empty improvement namespace.");
  const bytes = await boundedBundle(resolve(path));
  if (digestImprovement(bytes) !== expectedDigest) throw new Error("Improvement workspace bundle SHA-256 does not match.");
  const scratch = await mkdtemp(join(tmpdir(), "ta-workspace-import-"));
  const incoming = `refs/ta/improvement-incoming/${randomUUID()}`;
  let fetched: Map<string, string> | undefined;
  try {
    const bundle = join(scratch, "workspace.bundle");
    await writeFile(bundle, bytes, { flag: "wx" });
    const heads = await bundleHeads(workspace, bundle);
    const refs = Array.from(heads.keys(), (id) => `${improvementStoreRef(id)}:${incoming}/${id}`);
    await git(workspace, ["fetch", "--atomic", "--no-tags", "--no-auto-maintenance", "--no-write-fetch-head", bundle, ...refs]);
    fetched = heads;
    const states = new Map<string, unknown>();
    for (const [id, commit] of heads) {
      if ((await git(workspace, ["rev-parse", "--verify", `${incoming}/${id}`])).trim() !== commit) {
        throw new Error("Restored improvement reference does not match its bundle identity.");
      }
      states.set(id, await readImprovementStoreState(workspace, commit));
    }
    await validate(states);
    if ((await listImprovementObjects(workspace)).length) throw new Error("The improvement namespace changed during restore.");
    await updateImprovementStoreRefs(workspace,
      Array.from(heads, ([id, commit]) => `create ${improvementStoreRef(id)} ${commit}`));
    return { sha256: expectedDigest, ledgers: Object.fromEntries(heads) };
  } finally {
    try {
      if (fetched) {
        await updateImprovementStoreRefs(workspace, Array.from(fetched,
          ([id, commit]) => `delete ${incoming}/${id} ${commit}`));
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
}
