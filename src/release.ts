import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";

import { createAnalyzer } from "./analyze.ts";
import { collectCodeRevisions, sameCodeRevisions, subprocessProjector, type CodeRevisions } from "./code-projectors.ts";
import { parsePolicy, readPolicy } from "./policy.ts";
import { readReleaseRuntime, releaseRuntimeDigest, type ReleaseRuntime } from "./release-runtime.ts";
import type { Analysis, Policy } from "./types.ts";

const activeRef = "refs/ta/active";
const maxSnapshotBytes = 8 * 1024 * 1024;
const run = promisify(execFile);
const encode = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

type Provenance =
  | { kind: "checkout" }
  | { kind: "promotion"; decisionDirectory: string; decisionSha256?: string; code: CodeRevisions };

interface SnapshotContent {
  policy: Policy;
  policySha256: string;
  projector: string;
  projectorSha256: string;
  provenance: Provenance;
  previous: Release | null;
}

type ReleaseSnapshot = SnapshotContent & ({ version: 1 } | {
  version: 2;
  runtime: ReleaseRuntime;
  runtimeSha256: string;
});

interface Release {
  releaseId: string;
  snapshot: ReleaseSnapshot;
}

async function git(project: string, args: string[], input?: string) {
  const invocation = run("git", args, {
    cwd: project,
    env: { ...process.env, LC_ALL: "C", GIT_NO_REPLACE_OBJECTS: "1" },
    encoding: "utf8",
    timeout: 10_000,
    maxBuffer: maxSnapshotBytes,
  });
  invocation.child.stdin?.on("error", () => {});
  invocation.child.stdin?.end(input);
  return (await invocation).stdout;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function objectId(value: unknown): value is string {
  return typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
}

function digest(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function codeRevisions(value: unknown): value is CodeRevisions {
  return object(value) && objectId(value.baselineCommit) && objectId(value.candidateCommit)
    && digest(value.baselineSourceSha256) && digest(value.candidateSourceSha256);
}

function releaseRuntime(value: unknown): value is ReleaseRuntime {
  return object(value)
    && object(value.node) && typeof value.node.version === "string" && typeof value.node.platform === "string"
    && typeof value.node.architecture === "string" && digest(value.node.executableSha256)
    && digest(value.taSha256) && (
      (value.strategy === "ta-javascript-observation/node-projector-v1" && value.observer === "ta-javascript@1")
      || (value.strategy === "rea-javascript-observation/node-projector-v1" && object(value.rea)
        && typeof value.rea.version === "string" && digest(value.rea.packageSha256)));
}

async function isCheckout(project: string) {
  try {
    await lstat(join(project, ".git"));
    return true;
  } catch (error) {
    if (object(error) && error.code === "ENOENT") return false;
    throw error;
  }
}

async function readSnapshot(project: string, releaseId: string): Promise<ReleaseSnapshot> {
  try {
    return validateSnapshot(JSON.parse(await git(project, ["cat-file", "blob", releaseId])));
  } catch (error) {
    throw new Error(`Invalid release snapshot ${releaseId}.`, { cause: error });
  }
}

function validateSnapshot(value: unknown): ReleaseSnapshot {
  if (!object(value) || (value.version !== 1 && value.version !== 2) || typeof value.projector !== "string"
    || sha256(value.projector) !== value.projectorSha256
    || sha256(encode(parsePolicy(value.policy))) !== value.policySha256
    || !object(value.provenance)) {
    throw new Error("Release fields or digests do not match.");
  }
  if (value.version === 2 && (!releaseRuntime(value.runtime) || releaseRuntimeDigest(value.runtime) !== value.runtimeSha256)) {
    throw new Error("Release runtime fields or digest do not match.");
  }
  const { provenance, previous } = value;
  const savedCheckout = provenance.kind === "checkout" && previous === null;
  const savedPromotion = provenance.kind === "promotion" && codeRevisions(provenance.code)
    && provenance.code.candidateSourceSha256 === value.projectorSha256
    && typeof provenance.decisionDirectory === "string"
    && (value.version === 1 || digest(provenance.decisionSha256))
    && object(previous) && objectId(previous.releaseId) && object(previous.snapshot);
  if (!savedCheckout && !savedPromotion) throw new Error("Release provenance is incomplete.");
  return value as unknown as ReleaseSnapshot;
}

async function requireRuntime(snapshot: ReleaseSnapshot, runningSha256?: string) {
  if (snapshot.version === 1) {
    throw new Error("Legacy release has no bound runtime. Requalify the release before running it.");
  }
  if (snapshot.runtimeSha256 !== (runningSha256 ?? releaseRuntimeDigest(await readReleaseRuntime()))) {
    throw new Error("Release runtime does not match this installation. Restore its runtime or requalify the release.");
  }
}

function qualificationBaseline(snapshot: ReleaseSnapshot): Release | null {
  if (snapshot.provenance.kind !== "promotion") return null;
  // A runtime requalification adds history while retaining the same candidate.
  const { code } = snapshot.provenance;
  let prior = snapshot.previous;
  while (prior !== null) {
    const previous = validateSnapshot(prior.snapshot);
    if (previous.provenance.kind !== "promotion") return null;
    if (!sameCodeRevisions(code, previous.provenance.code)) return prior;
    prior = previous.previous;
  }
  return null;
}

async function activeRelease(project: string): Promise<Release | undefined> {
  if (!await isCheckout(project)) return undefined;
  let releaseId: string;
  try {
    releaseId = (await git(project, ["rev-parse", "--verify", "--quiet", activeRef])).trim();
  } catch (error) {
    if (object(error) && error.code === 1 && error.stderr === "") return undefined;
    throw error;
  }
  if (!objectId(releaseId)) throw new Error("Invalid active release object ID.");
  return { releaseId, snapshot: await readSnapshot(project, releaseId) };
}

async function writeSnapshot(project: string, snapshot: ReleaseSnapshot) {
  const encoded = encode(snapshot);
  if (Buffer.byteLength(encoded) > maxSnapshotBytes) {
    throw new Error("The retained release history exceeds the snapshot size limit.");
  }
  const releaseId = (await git(project, ["hash-object", "-w", "--stdin"], encoded)).trim();
  if (!objectId(releaseId)) throw new Error("Git did not write a release object ID.");
  return { releaseId, snapshot };
}

async function updateRelease(project: string, next: Release, expected: Release | undefined) {
  const expectedId = expected?.releaseId ?? "0".repeat(next.releaseId.length);
  try {
    await git(project, ["update-ref", "--no-deref", activeRef, next.releaseId, expectedId]);
  } catch (error) {
    throw new Error("Could not update the active release. Check whether it changed before retrying.", { cause: error });
  }
}

function summarize({ releaseId, snapshot }: Release) {
  const { policySha256, projectorSha256, provenance, previous } = snapshot;
  return { ref: activeRef, releaseId, previousReleaseId: previous?.releaseId ?? null,
    projectorSha256, policySha256, provenance,
    ...(snapshot.version === 2 ? { runtime: snapshot.runtime, runtimeSha256: snapshot.runtimeSha256 } : {}),
  };
}

export async function releaseStatus(project: string) {
  const release = await activeRelease(project);
  if (release === undefined) return { status: "checkout" as const, ref: activeRef, releaseId: null };
  const runtimeStatus = release.snapshot.version === 1 ? "legacy"
    : release.snapshot.runtimeSha256 === releaseRuntimeDigest(await readReleaseRuntime()) ? "compatible" : "mismatch";
  return {
    status: "active" as const, ...summarize(release), runtimeStatus,
    qualificationBaselineReleaseId: qualificationBaseline(release.snapshot)?.releaseId ?? null,
  } as const;
}

async function readApproval(decisionDirectory: string) {
  const receiptDirectory = resolve(decisionDirectory);
  const receiptBytes = await readFile(join(receiptDirectory, "decision.json"));
  const receipt: unknown = JSON.parse(receiptBytes.toString("utf8"));
  if (!object(receipt) || receipt.status !== "ready" || !codeRevisions(receipt.code)
    || !digest(receipt.policySha256) || typeof receipt.trialDirectory !== "string"
    || !isAbsolute(receipt.trialDirectory) || !Array.isArray(receipt.benchmarkDirectories)
    || !receipt.benchmarkDirectories.every((path) => typeof path === "string" && isAbsolute(path))) {
    throw new Error("Promotion requires a ready decision receipt.");
  }
  const { code, policySha256, trialDirectory, benchmarkDirectories, runDirectory: _receipt, ...findings } = receipt;
  return { receiptDirectory, decisionSha256: sha256(receiptBytes), code, policySha256, trialDirectory,
    benchmarkDirectories: benchmarkDirectories as string[], findings };
}

type Approval = Awaited<ReturnType<typeof readApproval>>;
type Requalification = {
  requalifyReleaseId: string;
  incumbent?: { releaseId: string; commit: string; projectorSha256: string; policySha256: string };
};

async function recheckApproval(project: string, approval: Approval, requalification?: Requalification) {
  const { code, policySha256, trialDirectory, benchmarkDirectories, findings } = approval;
  const { checkPromotion } = await import("./promotion.ts");
  const rechecked = await checkPromotion(project, trialDirectory, benchmarkDirectories, requalification);
  if (rechecked.status !== "ready") {
    throw new Error(`The promotion decision no longer passes. ${rechecked.reasons.join(" ")}`);
  }
  const { code: checkedCode, policySha256: checkedPolicySha256,
    trialDirectory: _trial, benchmarkDirectories: _benchmarks, runDirectory: _recheck, ...checkedFindings } = rechecked;
  if (!sameCodeRevisions(code, checkedCode) || policySha256 !== checkedPolicySha256
    || !isDeepStrictEqual(findings, checkedFindings)) {
    throw new Error("The promotion decision changed after approval.");
  }
}

async function storeAndActivate(project: string, current: Release | undefined, snapshot: ReleaseSnapshot) {
  const release = await writeSnapshot(project, snapshot);
  await readSnapshot(project, release.releaseId);
  await updateRelease(project, release, current);
  return release;
}

async function confirmRuntime(runtimeSha256: string) {
  if (releaseRuntimeDigest(await readReleaseRuntime()) !== runtimeSha256) {
    throw new Error("The installed runtime changed during release verification. Re-run qualification.");
  }
}

export async function promoteRelease(project: string, decisionDirectory: string) {
  if (!await isCheckout(project)) throw new Error("Promoting a release requires a Git checkout.");
  const current = await activeRelease(project);
  const approval = await readApproval(decisionDirectory);
  const { receiptDirectory, decisionSha256, code, policySha256, trialDirectory } = approval;
  if (current?.snapshot.projectorSha256 === code.candidateSourceSha256) {
    throw new Error("The candidate projector is already active. Use requalify if its runtime changed.");
  }
  if (current?.snapshot.provenance.kind === "promotion" && current.snapshot.policySha256 !== policySha256) {
    throw new Error("The trial policy does not match the active release policy.");
  }
  const runtime = await readReleaseRuntime();
  const runtimeSha256 = releaseRuntimeDigest(runtime);
  if (current && (current.snapshot.version === 2 || current.snapshot.provenance.kind === "promotion")) {
    await requireRuntime(current.snapshot, runtimeSha256);
  }
  await recheckApproval(project, approval);

  const [pinned, policy] = await Promise.all([
    collectCodeRevisions(project, code.baselineCommit, code.candidateCommit),
    readPolicy(join(trialDirectory, "candidate.json")),
  ]);
  if (!sameCodeRevisions(code, pinned.code) || sha256(encode(policy)) !== policySha256) {
    throw new Error("The approved code or policy changed after verification.");
  }
  await confirmRuntime(runtimeSha256);

  let previous: Release;
  if (current === undefined) {
    const [checkoutProjector, checkoutPolicy] = await Promise.all([
      readFile(join(project, "src", "project-observations.ts"), "utf8"),
      readPolicy(join(project, "policy.json")),
    ]);
    const projectorSha256 = sha256(checkoutProjector);
    if (projectorSha256 !== code.baselineSourceSha256) {
      throw new Error("The trial baseline does not match the checkout projector.");
    }
    previous = await writeSnapshot(project, {
      version: 2, runtime, runtimeSha256, policy: checkoutPolicy, policySha256: sha256(encode(checkoutPolicy)),
      projector: checkoutProjector, projectorSha256, provenance: { kind: "checkout" }, previous: null,
    });
  } else {
    const { provenance, projectorSha256 } = current.snapshot;
    if (projectorSha256 !== code.baselineSourceSha256
      || (provenance.kind === "promotion" && provenance.code.candidateCommit !== code.baselineCommit)) {
      throw new Error("The trial baseline does not match the active release.");
    }
    previous = current;
  }
  const release = await storeAndActivate(project, current, {
    version: 2, runtime, runtimeSha256, policy, policySha256, projector: pinned.candidateSource,
    projectorSha256: code.candidateSourceSha256,
    provenance: { kind: "promotion", decisionDirectory: receiptDirectory, decisionSha256, code },
    // Git cannot trace object IDs inside a blob. Retain the previous snapshot
    // here so it remains recoverable after Git prunes unreachable objects.
    previous,
  });
  return { status: "promoted" as const, ...summarize(release) };
}

export async function requalifyRelease(project: string) {
  const current = await activeRelease(project);
  const snapshot = current?.snapshot;
  const provenance = snapshot?.provenance;
  if (provenance?.kind !== "promotion") {
    throw new Error("Runtime requalification requires an active promoted release with an archived decision.");
  }
  const { code, decisionDirectory } = provenance;
  const runtime = await readReleaseRuntime();
  const runtimeSha256 = releaseRuntimeDigest(runtime);
  if (snapshot.version === 2 && snapshot.runtimeSha256 === runtimeSha256) {
    throw new Error("This release is already qualified for the installed runtime.");
  }

  const approval = await readApproval(decisionDirectory);
  if (snapshot.version === 2 && provenance.decisionSha256 !== approval.decisionSha256) {
    throw new Error("The archived decision has changed since the active release was approved.");
  }
  if (!sameCodeRevisions(code, approval.code) || snapshot.policySha256 !== approval.policySha256) {
    throw new Error("The archived decision does not describe the active release.");
  }
  const prior = qualificationBaseline(snapshot);
  const incumbent = prior?.snapshot.provenance.kind === "promotion" ? {
    releaseId: prior.releaseId,
    commit: prior.snapshot.provenance.code.candidateCommit,
    projectorSha256: prior.snapshot.projectorSha256,
    policySha256: prior.snapshot.policySha256,
  } : undefined;
  await recheckApproval(project, approval, { requalifyReleaseId: current.releaseId, incumbent });
  await confirmRuntime(runtimeSha256);
  const release = await storeAndActivate(project, current, {
    ...snapshot, version: 2, runtime, runtimeSha256, previous: current,
    provenance: { ...provenance, decisionSha256: approval.decisionSha256 },
  });
  return { status: "requalified" as const, ...summarize(release) };
}

export async function rollbackRelease(project: string) {
  const current = await activeRelease(project);
  if (current === undefined) throw new Error("There is no active release to roll back.");
  const previous = current.snapshot.previous;
  if (previous === null) throw new Error("There is no previous release to restore.");
  const previousSnapshot = validateSnapshot(previous.snapshot);
  await requireRuntime(previousSnapshot);
  const restored = await writeSnapshot(project, previousSnapshot);
  if (restored.releaseId !== previous.releaseId) {
    throw new Error("The retained previous release does not match its original object ID.");
  }
  await readSnapshot(project, restored.releaseId);
  await updateRelease(project, restored, current);
  return { status: "rolled-back" as const, ...summarize(restored) };
}

export async function analyzeReleased(project: string, directory: string): Promise<Analysis | undefined> {
  const release = await activeRelease(project);
  if (release === undefined) return undefined;
  await requireRuntime(release.snapshot);
  const { policy, projector } = release.snapshot;
  return subprocessProjector(projector)(await createAnalyzer().observe(directory), policy);
}
