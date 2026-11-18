import { isDeepStrictEqual } from "node:util";

import { inputIdentity } from "./improvement-identity.ts";
import { nextImprovement, proposeImprovement } from "./improvement.ts";
import { readWorkflowNoticeCandidate } from "./workflow-notices.ts";

export async function proposeWorkflowNotices(workspace: string, objectId: string, directory: string, receiptSha256: string) {
  const context = await nextImprovement(workspace, objectId);
  if (context.domain !== "workflow") throw new Error("Notice proposals require a workflow object.");
  const notice = await readWorkflowNoticeCandidate(directory, receiptSha256);
  if (!isDeepStrictEqual(notice.base, context.release.artifact)) {
    throw new Error("The notice base differs from the active workflow release.");
  }
  const hasCorrection = context.development.some((item) => Object.hasOwn(item, "expected"));
  const result = await proposeImprovement(workspace, objectId, {
    parent: context.release.id, budget: 1, candidates: hasCorrection ? [notice.artifact] : [],
  }, { method: "workflow-notices@1/" + notice.receiptSha256, contextSha256: inputIdentity(context.development) });
  return { ...result, receiptSha256: notice.receiptSha256 };
}
