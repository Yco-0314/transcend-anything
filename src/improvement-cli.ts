import {
  evaluatorIdentity, exportImprovement, importImprovement, improvementStatus, initializeImprovement, nextImprovement,
  observeImprovement, promoteImprovement, proposeGeneratedImprovement, proposeImprovement, readImprovementJson, replayImprovement, rescoreImprovement, requalifyImprovement,
  runImprovement, switchImprovement, trialImprovement,
} from "./improvement.ts";

export const improvementUsage = [
  "improvement-init <object> <spec.json>",
  "improvement-status <object>",
  "improvement-health <object> <limits.json>",
  "improvement-stage <object> <trial-id> <limits.json>",
  "improvement-shadow <object> <rollout-id> <request-id> <input.json>",
  "improvement-rollout-status <object>",
  "improvement-pause <object> <rollout-id>",
  "improvement-next <object>",
  "improvement-propose <object> [<candidate-pool.json> | --budget <count> [--use-feedback] [--learn-from <object[@snapshot]> ...]]",
  "improvement-propose <object> --budget <count> --required-fields <checks.json>",
  "improvement-query <object> <manifest.json>",
  "improvement-query-replay <object> <query-directory> <receipt-sha256>",
  "improvement-query-review <object> <query-directory> <receipt-sha256> <label.json>",
  "improvement-query-propose <object> <query-directory> <receipt-sha256> <reviewed-run-id>",
  "improvement-propose-notices <object> <notice-directory> <receipt-sha256>",
  "improvement-trial <object> <candidate.json>",
  "improvement-run [--strict] <object> <input.json> [trial-id]",
  "improvement-preflight <packet.json> <sha256>",
  "improvement-run-screened <object> <profile.json> <input.json> [request-id]",
  "improvement-collect <object> <sources.json>",
  "improvement-collect-replay <collection-directory> <source-directory> <report-sha256>",
  "improvement-collect-review <collection-directory> <source-directory> <reviews.json> <review-sha256>",
  "improvement-requalify <object> [release-id]",
  "improvement-run-once <object> <request-id> <input.json> [trial-id]",
  "improvement-analyze <object> <javascript-directory> [trial-id]",
  "improvement-run-evidence <object> <capture-directory> [trial-id]",
  "improvement-feedback <object> <run-id> <outcome.json>",
  "improvement-promote <object> <trial-id>",
  "improvement-rollback <object>",
  "improvement-restore <object> <release-id>",
  "improvement-replay <object> <run-id>",
  "improvement-rescore <object> <trial-id> <suite.json>",
  "improvement-export <object> <bundle-path>",
  "improvement-import <object> <bundle-path> <sha256>",
  "improvement-learning <campaign.json>",
  "improvement-learning-audit <run-directory> <packet-sha256>",
  "improvement-group-promote <plan.json>",
  "improvement-group-run <group> <input.json>",
  "improvement-group-requalify <group> [round-id]",
  "improvement-group-rollback <group>",
  "improvement-group-restore <group> <round-id>",
  "improvement-workspace-export <bundle-path>",
  "improvement-workspace-import <bundle-path> <sha256>",
  "improvement-backup <path>",
  "improvement-backup-restore <path> <sha256>",
  "improvement-correct <object> <run-id> <outcome.json>",
  "improvement-audit <packet.json>",
  "improvement-domain <domain>",
  "improvement-evaluate-batch <packet.json>",
];

export async function runImprovementCommand(workspace: string, [command, ...args]: string[], activePolicy: string) {
  if (command === "improvement-propose-notices" && args.length === 3) {
    const { proposeWorkflowNotices } = await import("./improvement-notice-proposal.ts");
    return proposeWorkflowNotices(workspace, args[0], args[1], args[2]);
  }
  if (command === "improvement-learning-audit" && args.length === 2) {
    const { auditImprovementLearning } = await import("./improvement-learning-audit.ts");
    return auditImprovementLearning(args[0], args[1]);
  }
  if (command === "improvement-run") {
    const strict = args[0] === "--strict";
    const parameters = strict ? args.slice(1) : args;
    if (parameters.length === 2 || parameters.length === 3) {
      const [objectId, inputPath, trialId] = parameters;
      const receipt = await runImprovement(workspace, objectId, await readImprovementJson(inputPath), trialId);
      if (strict && (receipt.baseline.status === "failed" || receipt.candidate?.status === "failed")) {
        process.exitCode = 1;
      }
      return receipt;
    }
  }
  if (command === "improvement-learning" && args.length === 1) {
    const { runImprovementLearning } = await import("./improvement-learning.ts");
    return runImprovementLearning(workspace, args[0]);
  }
  const [objectId, argument, extra] = args;
  const n = args.length;
  switch (command) {
    case "improvement-init":
      if (n === 2) return initializeImprovement(workspace, objectId, await readImprovementJson(argument));
      break;
    case "improvement-collect":
      if (n === 2) {
        const { collectWorkflowText } = await import("./workflow-collection.ts");
        return collectWorkflowText(workspace, objectId, argument);
      }
      break;
    case "improvement-collect-replay":
      if (n === 3) {
        const { replayWorkflowCollection } = await import("./workflow-collection.ts");
        return replayWorkflowCollection(workspace, objectId, argument, extra);
      }
      break;
    case "improvement-collect-review":
      if (n === 4) {
        const { scoreWorkflowReview } = await import("./workflow-collection-review.ts");
        return scoreWorkflowReview(workspace, objectId, argument, extra, args[3]);
      }
      break;
    case "improvement-status":
      if (n === 1) return improvementStatus(workspace, objectId);
      break;
    case "improvement-health":
      if (n === 2) {
        const { improvementHealth } = await import("./improvement-health.ts");
        return improvementHealth(workspace, objectId, await readImprovementJson(argument));
      }
      break;
    case "improvement-stage":
      if (n === 3) {
        const { stageImprovement } = await import("./improvement-rollout.ts");
        return stageImprovement(workspace, objectId, argument, await readImprovementJson(extra));
      }
      break;
    case "improvement-shadow":
      if (n === 4) {
        const { shadowImprovement } = await import("./improvement-rollout.ts");
        const reply = await shadowImprovement(workspace, objectId, argument, extra, args[3]);
        if (reply.outcome.status === "failed") process.exitCode = 1;
        return reply;
      }
      break;
    case "improvement-rollout-status":
      if (n === 1) {
        const { improvementRolloutStatus } = await import("./improvement-rollout.ts");
        return improvementRolloutStatus(workspace, objectId);
      }
      break;
    case "improvement-pause":
      if (n === 2) {
        const { pauseImprovementRollout } = await import("./improvement-rollout.ts");
        return pauseImprovementRollout(workspace, objectId, argument);
      }
      break;
    case "improvement-next":
      if (n === 1) return nextImprovement(workspace, objectId);
      break;
    case "improvement-query":
      if (n === 2) {
        const { runImprovementQuery } = await import("./improvement-review-query.ts");
        return runImprovementQuery(workspace, objectId, argument);
      }
      break;
    case "improvement-query-replay":
      if (n === 3) {
        const { replayImprovementQuery } = await import("./improvement-review-query.ts");
        return replayImprovementQuery(workspace, objectId, argument, extra);
      }
      break;
    case "improvement-query-review":
      if (n === 4) {
        const { reviewImprovementQuery } = await import("./improvement-review-query.ts");
        return reviewImprovementQuery(workspace, objectId, argument, extra, args[3]);
      }
      break;
    case "improvement-query-propose":
      if (n === 4) {
        const { proposeImprovementQuery } = await import("./improvement-review-query.ts");
        return proposeImprovementQuery(workspace, objectId, argument, extra, args[3]);
      }
      break;
    case "improvement-propose":
      if (n === 1) return proposeGeneratedImprovement(workspace, objectId, 4);
      if (n === 2) return proposeImprovement(workspace, objectId, await readImprovementJson(argument));
      if (argument === "--budget" && /^(?:[1-9]|10)$/u.test(extra)) {
        if (n === 5 && args[3] === "--required-fields") {
          const { proposeRequiredImprovement } = await import("./improvement-required-proposal.ts");
          return proposeRequiredImprovement(workspace, objectId, Number(extra), args[4]);
        }
        const guided = args[3] === "--use-feedback";
        const rest = args.slice(guided ? 4 : 3);
        if (!rest.length || (rest.length >= 2 && rest[0] === "--learn-from")) {
          return proposeGeneratedImprovement(workspace, objectId, Number(extra),
            rest.length ? rest.slice(1) : undefined, guided ? "feedback-window" : undefined);
        }
      }
      break;
    case "improvement-domain":
      if (n === 1) {
        const { isImprovementDomain, improvementDomainContract } = await import("./improvement-domains.ts");
        if (!isImprovementDomain(objectId)) throw new Error("Unknown improvement domain.");
        return improvementDomainContract(objectId);
      }
      break;
    case "improvement-evaluate-batch":
      if (n === 1) {
        const { evaluateCachedImprovement, isImprovementDomain } = await import("./improvement-domains.ts");
        const packet = await readImprovementJson(objectId) as {
          domain?: unknown; artifact?: unknown; batches?: { cases: unknown; sourceSha256?: string; key?: string }[];
        } | null;
        if (!packet || !isImprovementDomain(packet.domain) || !Array.isArray(packet.batches)
            || packet.batches.length < 1 || packet.batches.length > 32) {
          throw new Error("An improvement evaluation batch requires a domain, artifact and 1–32 batches.");
        }
        const evaluator = await evaluatorIdentity();
        const evaluations = [];
        const signal = AbortSignal.timeout(120_000);
        for (const item of packet.batches) {
          if (!item || !Object.hasOwn(item, "cases")) throw new Error("An improvement evaluation batch is missing cases.");
          evaluations.push(await evaluateCachedImprovement(packet.domain, packet.artifact, item.cases,
            { evaluator, sourceSha256: item.sourceSha256, key: item.key }, { signal }));
        }
        return { domain: packet.domain, evaluator, evaluations };
      }
      break;
    case "improvement-group-promote":
      if (n === 1) {
        const { promoteImprovementGroup } = await import("./improvement-governance.ts");
        return promoteImprovementGroup(workspace, await readImprovementJson(objectId));
      }
      break;
    case "improvement-group-run":
      if (n === 2) {
        const { runImprovementGroup } = await import("./improvement-governance.ts");
        return runImprovementGroup(workspace, objectId, await readImprovementJson(argument));
      }
      break;
    case "improvement-group-requalify":
      if (n === 1 || n === 2) {
        const { requalifyImprovementGroup } = await import("./improvement-governance.ts");
        return requalifyImprovementGroup(workspace, objectId, argument);
      }
      break;
    case "improvement-group-rollback":
    case "improvement-group-restore":
      if (n === (command === "improvement-group-rollback" ? 1 : 2)) {
        const { switchImprovementGroup } = await import("./improvement-governance.ts");
        return switchImprovementGroup(workspace, objectId, argument);
      }
      break;
    case "improvement-correct":
      if (n === 3) {
        const { correctImprovementFeedback } = await import("./improvement-governance.ts");
        return correctImprovementFeedback(workspace, objectId, argument, await readImprovementJson(extra));
      }
      break;
    case "improvement-workspace-export":
      if (n === 1) {
        const { validateRestoredWorkspace } = await import("./improvement-governance.ts");
        const { exportImprovementWorkspaceStore } = await import("./improvement-workspace-store.ts");
        return exportImprovementWorkspaceStore(workspace, objectId, validateRestoredWorkspace);
      }
      break;
    case "improvement-workspace-import":
      if (n === 2) {
        const { validateRestoredWorkspace } = await import("./improvement-governance.ts");
        const { importImprovementWorkspaceStore } = await import("./improvement-workspace-store.ts");
        return importImprovementWorkspaceStore(workspace, objectId, argument, validateRestoredWorkspace);
      }
      break;
    case "improvement-backup":
      if (n === 1) {
        const { exportImprovementBackup } = await import("./improvement-backup.ts");
        return exportImprovementBackup(workspace, objectId);
      }
      break;
    case "improvement-backup-restore":
      if (n === 2) {
        const { importImprovementBackup } = await import("./improvement-backup.ts");
        return importImprovementBackup(workspace, objectId, argument);
      }
      break;
    case "improvement-audit":
      if (n === 1) {
        const { auditImprovementEvaluator } = await import("./improvement-audit.ts");
        return auditImprovementEvaluator(workspace, await readImprovementJson(objectId));
      }
      break;
    case "improvement-preflight":
      if (n === 2) {
        const { readBounded } = await import("./local-archive.ts");
        const { verifyExperiment } = await import("./experiment-preflight.ts");
        return verifyExperiment(await readBounded(objectId, 2 * 1024 * 1024), argument);
      }
      break;
    case "improvement-run-screened":
      if (n === 3 || n === 4) {
        const { runScreenedImprovement } = await import("./screened-input.ts");
        return runScreenedImprovement(workspace, objectId, await readImprovementJson(argument), extra, args[3]);
      }
      break;
    case "improvement-run-once":
      if (n === 3 || n === 4) return runImprovement(workspace, objectId, await readImprovementJson(extra), args[3], undefined, argument);
      break;
    case "improvement-requalify":
      if (n === 1 || n === 2) return requalifyImprovement(workspace, objectId, argument);
      break;
    case "improvement-trial":
      if (n === 2) return trialImprovement(workspace, objectId, await readImprovementJson(argument));
      break;
    case "improvement-analyze":
      if (n === 2 || n === 3) {
        const { prepareJavaScriptImprovement } = await import("./improvement-javascript.ts");
        const { input, provenance } = await prepareJavaScriptImprovement(workspace, argument, activePolicy);
        return runImprovement(workspace, objectId, input, extra, provenance);
      }
      break;
    case "improvement-run-evidence":
      if (n === 2 || n === 3) {
        const { readArtifactCapture } = await import("./artifact-capture.ts");
        const { capture, evidence } = await readArtifactCapture(argument);
        if (capture.schemaVersion !== 1) throw new Error("Verified improvement input requires a full-artifact capture.");
        return runImprovement(workspace, objectId, { source: "artifact", capture, evidence }, extra, {
          artifactSha256: capture.artifact.sha256, evidenceSha256: capture.evidenceSha256,
          evidenceId: capture.evidenceId, provider: capture.provider,
        });
      }
      break;
    case "improvement-feedback":
      if (n === 3) return observeImprovement(workspace, objectId, argument, await readImprovementJson(extra));
      break;
    case "improvement-promote":
      if (n === 2) return promoteImprovement(workspace, objectId, argument);
      break;
    case "improvement-rollback":
      if (n === 1) return switchImprovement(workspace, objectId);
      break;
    case "improvement-restore":
      if (n === 2) return switchImprovement(workspace, objectId, argument);
      break;
    case "improvement-replay":
      if (n === 2) return replayImprovement(workspace, objectId, argument);
      break;
    case "improvement-rescore":
      if (n === 3) return rescoreImprovement(workspace, objectId, argument, await readImprovementJson(extra));
      break;
    case "improvement-export":
      if (n === 2) return exportImprovement(workspace, objectId, argument);
      break;
    case "improvement-import":
      if (n === 3) return importImprovement(workspace, objectId, argument, extra);
      break;
  }
  const usage = improvementUsage.find((line) => line.split(" ")[0] === command);
  if (usage) throw new Error(`Usage: ta [--workspace <directory>] ${usage}`);
  throw new Error(`Unknown command: ${command}. Run ta --help to list commands.`);
}
