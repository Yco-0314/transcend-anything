import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const activeRef = "refs/ta/strategy";
const retainedRef = (releaseId: string) => `refs/ta/strategy-history/${releaseId}`;
const strategyFile = "strategy.json";
const decisionFile = "decision.json";
const run = promisify(execFile);
const encode = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");

const orders = ["reported-first", "source-first", "failure-source-first"] as const;
export type StrategyOrder = typeof orders[number];

export function createStrategy(order: StrategyOrder) {
  if (!orders.includes(order)) throw new Error("Invalid strategy evidence order.");
  const definition = { schemaVersion: 1 as const, order };
  return { ...definition, sha256: sha256(encode(definition)) };
}

export type Strategy = ReturnType<typeof createStrategy>;

interface StrategyRelease {
  releaseId: string;
  parentReleaseId: string | null;
  strategy: Strategy;
  decisionSha256: string | null;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function objectId(value: string) {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)) {
    throw new Error("Invalid strategy release object ID.");
  }
  return value;
}

function parseStrategy(input: unknown) {
  if (!record(input) || input.schemaVersion !== 1 || typeof input.order !== "string"
    || Object.keys(input).length !== 3 || !orders.includes(input.order as StrategyOrder)) {
    throw new Error("Invalid strategy artifact.");
  }
  const strategy = createStrategy(input.order as StrategyOrder);
  if (input.sha256 !== strategy.sha256) throw new Error("Strategy artifact digest does not match.");
  return strategy;
}

function checkReceipt(bytes: Buffer, parent: Pick<StrategyRelease, "releaseId" | "strategy">, candidate: Strategy) {
  let receipt: unknown;
  try {
    receipt = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    throw new Error("Invalid strategy qualification receipt.", { cause: error });
  }
  if (!record(receipt) || receipt.kind !== "strategy-qualification" || receipt.schemaVersion !== 1
    || receipt.status !== "ready" || receipt.parentReleaseId !== parent.releaseId
    || receipt.parentStrategySha256 !== parent.strategy.sha256 || receipt.candidateStrategySha256 !== candidate.sha256
    || typeof receipt.evidenceSha256 !== "string" || !/^[0-9a-f]{64}$/.test(receipt.evidenceSha256)) {
    throw new Error("A ready strategy qualification receipt must bind this parent, candidate, and evidence.");
  }
}

async function git(project: string, arguments_: string[], input?: Buffer | string) {
  const invocation = run("git", arguments_, {
    cwd: project,
    env: { ...process.env, LC_ALL: "C", GIT_NO_REPLACE_OBJECTS: "1" },
    encoding: "buffer",
    timeout: 10_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  invocation.child.stdin?.on("error", () => {});
  invocation.child.stdin?.end(input);
  return (await invocation).stdout;
}

async function pathExists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (record(error) && error.code === "ENOENT") return false;
    throw error;
  }
}

async function readStrategy(project: string, id: string) {
  const bytes = await git(project, ["cat-file", "blob", `${id}:${strategyFile}`]);
  const strategy = parseStrategy(JSON.parse(bytes.toString("utf8")));
  if (!bytes.equals(Buffer.from(encode(strategy)))) throw new Error("Strategy artifact is not canonical.");
  return strategy;
}

export async function readStrategyRelease(project: string, releaseId: string): Promise<StrategyRelease> {
  const id = objectId(releaseId);
  const [lineage, strategy] = await Promise.all([
    git(project, ["rev-list", "--parents", "-n", "1", id]), readStrategy(project, id),
  ]);
  const [commit, parent, extra] = lineage.toString("utf8").trim().split(/ +/u);
  if (commit !== id || extra !== undefined) throw new Error("Invalid strategy release lineage.");
  if (parent === undefined) return { releaseId, parentReleaseId: null, strategy, decisionSha256: null };
  const parentReleaseId = objectId(parent);
  const [parentStrategy, receipt] = await Promise.all([
    readStrategy(project, parentReleaseId), git(project, ["cat-file", "blob", `${id}:${decisionFile}`]),
  ]);
  checkReceipt(receipt, { releaseId: parentReleaseId, strategy: parentStrategy }, strategy);
  return { releaseId, parentReleaseId, strategy, decisionSha256: sha256(receipt) };
}

async function refId(project: string, ref: string) {
  try {
    return (await git(project, ["rev-parse", "--verify", "--quiet", ref])).toString("utf8").trim();
  } catch (error) {
    if (record(error) && error.code === 1 && Buffer.isBuffer(error.stderr) && error.stderr.length === 0) return undefined;
    throw error;
  }
}

export async function readActiveStrategy(project: string): Promise<StrategyRelease | undefined> {
  if (!await pathExists(join(project, ".git"))) return undefined;
  try {
    const id = await refId(project, activeRef);
    if (id !== undefined) return await readStrategyRelease(project, id);
    const refPath = (await git(project, ["rev-parse", "--git-path", activeRef])).toString("utf8").trimEnd();
    if (await pathExists(resolve(project, refPath))) throw new Error("Unresolvable active strategy reference.");
  } catch (error) {
    throw new Error("Invalid active strategy reference or artifact.", { cause: error });
  }
  if ((await git(project, ["for-each-ref", "--count=1", "refs/ta/strategy-history"])).length > 0) {
    throw new Error("Active strategy reference is missing for an initialized strategy history.");
  }
  return undefined;
}

async function store(project: string, strategy: Strategy, approval?: { parentReleaseId: string; receipt: Buffer }) {
  const strategyId = objectId((await git(project, ["hash-object", "-w", "--stdin"], encode(strategy))).toString("utf8").trim());
  const entries = [`100644 blob ${strategyId}\t${strategyFile}\n`];
  if (approval !== undefined) {
    const receiptId = objectId((await git(project, ["hash-object", "-w", "--stdin"], approval.receipt)).toString("utf8").trim());
    entries.unshift(`100644 blob ${receiptId}\t${decisionFile}\n`);
  }
  const treeId = objectId((await git(project, ["mktree"], entries.join(""))).toString("utf8").trim());
  const arguments_ = ["-c", "user.name=TA Strategy", "-c", "user.email=ta-strategy@localhost", "-c", "commit.gpgSign=false", "commit-tree", treeId];
  if (approval !== undefined) arguments_.push("-p", approval.parentReleaseId);
  arguments_.push("-m", "TA strategy release");
  const id = (await git(project, arguments_)).toString("utf8").trim();
  return readStrategyRelease(project, id);
}

async function activate(project: string, next: StrategyRelease, expectedReleaseId?: string) {
  const expected = expectedReleaseId ?? "0".repeat(next.releaseId.length);
  try {
    await git(project, ["update-ref", "--stdin"], [
      "option no-deref", `update ${activeRef} ${next.releaseId} ${expected}`,
      "option no-deref", `update ${retainedRef(next.releaseId)} ${next.releaseId}`, "",
    ].join("\n"));
  } catch (error) {
    throw new Error("Could not update the active strategy. Check the expected active release before retrying.", { cause: error });
  }
  return next;
}

export async function initializeStrategy(project: string, order: StrategyOrder = "reported-first") {
  if (!await pathExists(join(project, ".git"))) throw new Error("Initializing an active strategy requires a Git checkout.");
  if (await readActiveStrategy(project)) throw new Error("The strategy is already initialized.");
  const release = await store(project, createStrategy(order));
  return activate(project, release);
}

export async function promoteStrategy(project: string, input: { expectedReleaseId: string; candidate: Strategy; receipt: Buffer }) {
  const { expectedReleaseId } = input;
  const candidate = parseStrategy(input.candidate);
  const receipt = Buffer.from(input.receipt);
  const current = await activeAt(project, expectedReleaseId);
  if (current.strategy.sha256 === candidate.sha256) throw new Error("The candidate strategy is already active.");
  checkReceipt(receipt, current, candidate);
  const release = await store(project, candidate, { parentReleaseId: current.releaseId, receipt });
  return activate(project, release, expectedReleaseId);
}

async function activeAt(project: string, expectedReleaseId: string) {
  const current = await readActiveStrategy(project);
  if (!current || current.releaseId !== expectedReleaseId) throw new Error("The strategy baseline is stale or uninitialized.");
  return current;
}

export async function rollbackStrategy(project: string, expectedReleaseId: string) {
  const current = await activeAt(project, expectedReleaseId);
  if (current.parentReleaseId === null) throw new Error("The active strategy has no parent release to roll back to.");
  const parent = await readStrategyRelease(project, current.parentReleaseId);
  return activate(project, parent, expectedReleaseId);
}

export async function restoreStrategy(project: string, expectedReleaseId: string, targetReleaseId: string) {
  const id = objectId(targetReleaseId);
  const current = await activeAt(project, expectedReleaseId);
  const retained = await refId(project, retainedRef(id));
  if (retained === undefined) throw new Error("No retained strategy release exists for this object ID.");
  if (retained !== id) throw new Error("The retained strategy release does not match its original object ID.");
  const next = await readStrategyRelease(project, id);
  if (next.parentReleaseId !== current.releaseId) {
    throw new Error("A restored strategy must be an approved direct successor of the active release.");
  }
  return activate(project, next, expectedReleaseId);
}
