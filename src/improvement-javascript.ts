import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { decodeTaEvidence } from "./analyze.ts";
import { readPolicy } from "./policy.ts";
import { captureArtifact, readArtifactCapture } from "./artifact-capture.ts";
import type { EvidenceFacts, Policy } from "./types.ts";

type JavaScriptImprovementPreparation = {
  input: { facts: EvidenceFacts; policy: Policy };
  provenance: { artifactSha256: string; evidenceSha256: string; evidenceId: string; provider: string };
};

const capability = "analyze-javascript-application";

/** Prepare projector input from passive TA analysis of an owned, extracted local JavaScript tree. */
export async function prepareJavaScriptImprovement(
  workspace: string, target: string, policyPath: string,
): Promise<JavaScriptImprovementPreparation> {
  if (!target || target.includes("\0") || !(await lstat(resolve(target))).isDirectory()) {
    throw new Error("JavaScript improvement requires an extracted local directory.");
  }
  const [root, source, policy] = await Promise.all([realpath(workspace), realpath(target), readPolicy(policyPath)]);
  const archivePath = relative(source, join(root, "runs"));
  if (!isAbsolute(archivePath) && archivePath !== ".." && !archivePath.startsWith(`..${sep}`)) {
    throw new Error("The JavaScript source tree contains the capture archive. Choose an extracted directory or a separate workspace.");
  }

  const { runDirectory, capture: recorded } = await captureArtifact(root, capability, source);
  const { capture, raw } = await readArtifactCapture(runDirectory);
  if (capture.capability !== capability || capture.artifact.kind !== "directory"
      || !isDeepStrictEqual(capture, recorded)) {
    throw new Error("The saved TA capture differs from the recorded JavaScript subject.");
  }

  // The reader verified the archived bytes, and the decoder verifies the source bytes behind each link.
  const facts = await decodeTaEvidence(source, raw);
  return {
    input: { facts, policy },
    provenance: {
      artifactSha256: capture.artifact.sha256,
      evidenceSha256: capture.evidenceSha256,
      evidenceId: capture.evidenceId,
      provider: capture.provider,
    },
  };
}
