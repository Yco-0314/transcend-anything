import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

type Runtime = {
  node: { version: string; platform: string; architecture: string; executableSha256: string };
  taSha256: string;
};

export type ReleaseRuntime = Runtime & (
  | { strategy: "ta-javascript-observation/node-projector-v1"; observer: "ta-javascript@1" }
  | { strategy: "rea-javascript-observation/node-projector-v1"; rea: { version: string; packageSha256: string } }
);

const directory = dirname(fileURLToPath(import.meta.url));
const extension = extname(fileURLToPath(import.meta.url));
const runtimeModules = ["analyze", "benchmark-score", "benchmark", "cli", "code-projectors", "evaluate",
  "javascript-source", "javascript-syntax", "javascript-collection-edits", "javascript-window-sites", "policy",
  "promotion-policy", "promotion", "release-runtime", "release", "trial", "trial-archive"];
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

async function executableDigest(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) hash.update(chunk);
  return hash.digest("hex");
}

export async function readReleaseRuntime(): Promise<ReleaseRuntime> {
  const files = runtimeModules.map((module) => module + extension);
  const [nodeSha256, taFiles] = await Promise.all([
    executableDigest(process.execPath),
    Promise.all(files.map(async (file) => [file, sha256(await readFile(join(directory, file)))])),
  ]);
  return {
    strategy: "ta-javascript-observation/node-projector-v1",
    observer: "ta-javascript@1",
    node: { version: process.version, platform: process.platform, architecture: process.arch, executableSha256: nodeSha256 },
    taSha256: sha256(JSON.stringify(taFiles)),
  };
}

export function releaseRuntimeDigest(runtime: ReleaseRuntime): string {
  return sha256(JSON.stringify(runtime));
}
