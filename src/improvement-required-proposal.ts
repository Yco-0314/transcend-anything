import { collectionFeedbackDigest } from "./collection-search-history.ts";
import { type DataQualityArtifactV1 } from "./improvement-domains.ts";
import { inputIdentity } from "./improvement-identity.ts";
import { assertImprovementReleaseRunnable, proposalContext, proposeImprovement, readImprovementLedger } from "./improvement.ts";
import { readBounded } from "./local-archive.ts";
import { proposeRequiredFeedback, requiredFeedbackMethod } from "./quality-required-feedback.ts";
import { decodeUniqueJson } from "./workflow-notice-json.ts";

export async function proposeRequiredImprovement(workspace: string, objectId: string, budget: number, path: string) {
  const { state } = await readImprovementLedger(workspace, objectId);
  if (state.domain !== "data-quality") throw new Error("Required-field proposals require a data-quality object.");
  const context = proposalContext(state, true);
  await assertImprovementReleaseRunnable(state, context.release);
  const declarations = decodeUniqueJson(await readBounded(path, 256 * 1024), "Required-field declarations");
  const examples = context.development.filter(example => Object.hasOwn(example, "expected"));
  const { candidates, planning } = await proposeRequiredFeedback(context.release.artifact as DataQualityArtifactV1,
    declarations, examples, budget);
  const method = requiredFeedbackMethod;
  const requiredFields = { planning, declarations: declarations as DataQualityArtifactV1,
    allowlistSha256: inputIdentity(declarations), feedbackSha256: collectionFeedbackDigest(examples) };
  const result = await proposeImprovement(workspace, objectId, { parent: context.release.id, budget, candidates },
    { method, contextSha256: inputIdentity(context.development), includeAccepted: true, requiredFields });
  return { ...result, generation: { method, developmentRuns: examples.map(example => example.runId), candidates: candidates.length } };
}
