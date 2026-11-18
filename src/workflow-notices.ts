import { lstat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { digestImprovement as sha, encodeImprovement as encode } from "./improvement-store.ts";
import { readBounded, writeLocalArchive } from "./local-archive.ts";
import { decodeNoticeJson } from "./workflow-notice-json.ts";
import { checkDigest, checkInstant, parseNoticeManifest, readClaims, resolveNoticeRules } from "./workflow-notice-rules.ts";

const manifestLimit = 1024 * 1024;
const sourceLimit = 4 * 1024 * 1024;
const reviewLimit = 256 * 1024;
const archiveLimit = 16 * 1024 * 1024;
const receiptLimit = 1024 * 1024;

type Reader = (file: string, digest: string, limit: number) => Promise<Buffer>;

async function materialize(manifestBytes: Buffer, asOf: string, read: Reader) {
  checkInstant(asOf);
  const manifest = parseNoticeManifest(manifestBytes);
  const files: Record<string, Buffer> = { "manifest.json": manifestBytes };
  const claims: ReturnType<typeof readClaims> = [];
  const sources = [];
  let remaining = archiveLimit - manifestBytes.length;
  async function load(file: string, digest: string, limit: number) {
    const name = digest + ".bin";
    // Each named input must match its own declaration, even when two declarations claim identical bytes.
    const bytes = await read(file, digest, Math.min(limit, remaining));
    if (sha(bytes) !== digest) throw new Error("Notice snapshot digest differs: " + file);
    files[name] ??= bytes;
    remaining -= bytes.length;
    return bytes;
  }
  for (const s of manifest.sources) {
    if (s.availableAt > asOf) continue;
    const evidence = await load(s.file, s.sha256, sourceLimit);
    const reviews = await load(s.changesFile, s.changesSha256, reviewLimit);
    const batch = readClaims(s, reviews, evidence, manifest.matchFields);
    if (claims.length + batch.length > 1024) throw new Error("Too many eligible notice assertions.");
    claims.push(...batch);
    sources.push({ id: s.id, availableAt: s.availableAt, url: s.url, sourceSha256: s.sha256, changesSha256: s.changesSha256 });
  }
  const { artifact, decisions, replacedBaseRules } = resolveNoticeRules(manifest, claims);
  if (artifact) files["artifact.json"] = Buffer.from(encode(artifact));
  const assertions = claims.map(({ id, source, when, then, byteOffset, sizeBytes, quoteSha256, supersedes }) =>
    ({ id, source, when, then, byteOffset, sizeBytes, quoteSha256, supersedes }));
  const receipt = { schemaVersion: 1, method: "reviewed-workflow-notices@1", asOf, manifestSha256: sha(manifestBytes),
    baseSha256: sha(encode(manifest.base)), matchFields: manifest.matchFields, sources, assertions, decisions, replacedBaseRules,
    status: artifact ? "ready" as const : "blocked" as const, artifactSha256: artifact ? sha(files["artifact.json"]) : null };
  files["receipt.json"] = Buffer.from(encode(receipt));
  if (files["receipt.json"].length > receiptLimit) throw new Error("Notice receipt exceeds its byte budget.");
  return { files, receipt, base: manifest.base, artifact };
}

type Receipt = Awaited<ReturnType<typeof materialize>>["receipt"];
function summary(runDirectory: string, receiptSha256: string, receipt: Receipt) {
  return { runDirectory, receiptSha256, status: receipt.status, asOf: receipt.asOf, baseSha256: receipt.baseSha256,
    artifactSha256: receipt.artifactSha256, eligibleSources: receipt.sources.length,
    conflicts: receipt.decisions.filter((item) => item.status === "conflict") };
}

export async function compileWorkflowNotices(workspace: string, manifestPath: string, manifestSha256: string, asOf: string) {
  checkDigest(manifestSha256);
  const path = resolve(manifestPath);
  const raw = await readBounded(path, manifestLimit);
  if (sha(raw) !== manifestSha256) throw new Error("Workflow notice manifest digest differs.");
  const { files, receipt } = await materialize(raw, asOf, (file, _digest, limit) => readBounded(join(dirname(path), file), limit));
  const runDirectory = await writeLocalArchive(workspace, "workflow-notices", files);
  return summary(runDirectory, sha(files["receipt.json"]), receipt);
}

async function verify(directory: string, expected: string) {
  checkDigest(expected);
  const path = resolve(directory);
  const saved = await readBounded(join(path, "receipt.json"), receiptLimit);
  if (sha(saved) !== expected) throw new Error("Workflow notice receipt digest differs.");
  const identity = decodeNoticeJson(saved);
  if (!identity || typeof identity !== "object" || !("asOf" in identity) || !("manifestSha256" in identity)) {
    throw new Error("Invalid notice receipt.");
  }
  checkInstant(identity.asOf);
  const raw = await readBounded(join(path, "manifest.json"), manifestLimit);
  if (sha(raw) !== identity.manifestSha256) throw new Error("Archived notice manifest digest differs.");
  const generated = await materialize(raw, identity.asOf, (_name, digest, limit) => readBounded(join(path, digest + ".bin"), limit));
  if (!saved.equals(generated.files["receipt.json"])) throw new Error("Workflow notice decisions differ on replay.");
  const target = join(path, "artifact.json");
  if (generated.artifact) {
    const archived = await readBounded(target, generated.files["artifact.json"].length);
    if (!archived.equals(generated.files["artifact.json"])) throw new Error("Archived notice candidate differs on replay.");
  } else if (await lstat(target).then(() => true, (e: NodeJS.ErrnoException) => { if (e.code === "ENOENT") return false; throw e; })) {
    throw new Error("A conflicted notice archive contains a candidate.");
  }
  return generated;
}

export async function replayWorkflowNotices(directory: string, receiptSha256: string) {
  const { receipt } = await verify(directory, receiptSha256);
  return summary(resolve(directory), receiptSha256, receipt);
}

export async function readWorkflowNoticeCandidate(directory: string, receiptSha256: string) {
  const { base, artifact } = await verify(directory, receiptSha256);
  if (!artifact) throw new Error("Conflicting notice assertions have no candidate.");
  return { base, artifact, receiptSha256 };
}
