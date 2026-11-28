#!/usr/bin/env node
import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createAnalyzer } from "./analyze.ts";
import { subprocessProjector } from "./code-projectors.ts";
import { readPolicy } from "./policy.ts";
import { compare, iterate, iterateCode, replay, type CandidateSource } from "./trial.ts";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const fromSource = fileURLToPath(import.meta.url).endsWith(".ts");

const commandUsage = [
  "workflow-notices <manifest.json> <manifest-sha256> <as-of>",
  "workflow-notices-replay <run-directory> <receipt-sha256>",
  "analyze <directory> [policy.json]",
  "evaluate <candidate.json> [baseline.json]",
  "iterate [candidate.json | --codex]",
  "replay [--archived-evidence] <run-directory>",
  "code-trial <baseline-ref> <candidate-ref> [policy.json]",
  "engine-trial <worker> [repetitions]",
  "strategy-trial [--codex]",
  "strategy-init",
  "strategy-status",
  "strategy-next [previous-qualification]",
  "strategy-promote <qualification>",
  "strategy-rollback",
  "strategy-restore <release-id>",
  "strategy-validation",
  "benchmark prepare <code-trial-run> [suite]",
  "benchmark score <benchmark-run>",
  "promotion-check <code-trial-run> <benchmark-run> [benchmark-run ...]",
  "promote <promotion-decision-directory>",
  "release-status",
  "rollback",
  "requalify",
  "object-trial <baseline-directory> <candidate-directory>",
  "mcp",
  "artifact-capabilities",
  "measurement-calibrate <training.json>",
  "measurement-update <calibration-directory> <receipt-sha256> <added-training.json>",
  "measurement-decide <case.json> <calibration-directory> <receipt-sha256> [--intake <manifest.json> <manifest-sha256>]",
  "measurement-replay <archive-directory> <receipt-sha256>",
  "measurement-review <decision-directory> <receipt-sha256> <reference.json>",
  "measurement-review-replay <review-directory> <receipt-sha256>",
  "measurement-update-from-review <calibration-directory> <calibration-sha256> <review-directory> <review-sha256>",
  "field-map-plan <task.json>",
  "field-map-observe <plan-directory> <receipt-sha256> <observations.json>",
  "field-map-audit <plan-directory> <receipt-sha256> <checks.json>",
  "field-map-replay <archive-directory> <receipt-sha256>",
  "field-map-catalog <audits.json> [--synthesize-marker]",
  "field-map-catalog-replay <archive-directory> <receipt-sha256>",
  "artifact-capture <capability> <path>",
  "artifact-replay <capture-directory>",
  "native-call-graph <capture-directory> <root-address> <callers|callees> <depth> [max-sites]",
  "native-integer-behavior <capture-directory> <function-address>",
  "native-xrefs <capture-directory> [<from|to> <coordinate>]",
  "artifact-enroll <capability> <path>",
  "artifact-compare <capture-directory> <claims.json>",
  "artifact-compare-replay <comparison-directory>",
  "rebuild-web <study.json> [parent-build-directory]",
  "rebuild-web-check <build-directory> <expected.json>",
  "rebuild-web-replay <build-directory>",
  "logic-trial <logic.json>",
  "logic-export-rtl <logic.json>",
  "logic-rtl-replay <build-directory>",
  "rtl-state-trial <machine.json>",
  "rtl-state-replay <build-directory>",
  "u16-compile <source.u16>",
  "u16-compile --target <c11|linux-kernel> <source.u16>",
  "u16-trial <baseline.u16> <candidate.u16> <reference.u16le>",
  "u16-trial-replay <trial-directory>",
  "int8-linear-trial <packet.json> [--optimize-for <storage|macs>]",
  "int8-linear-replay <trial-directory> <receipt-sha256>",
  "int8-network-probes <network.json> <probes.json>",
  "int8-network-probes-replay <run-directory> <receipt-sha256>",
  "int8-network-compile <network.json>",
  "int8-network-replay <network-directory> <receipt-sha256>",
  "int8-linear-synthesize <trial-directory> <receipt-sha256>",
  "int8-linear-synthesis-replay <synthesis-directory> <receipt-sha256> <trial-directory>",
  "int8-linear-measure <trial-directory> <receipt-sha256> <absolute-compiler-path>",
  "int8-linear-measure-audit <measurement-directory> <measurement-sha256> <trial-directory>",
  "probe-policy <catalog.json> [--history <history.json>]",
  "probe-policy-fit <catalog.json> [--history <history.json>]",
  "probe-policy-replay <run-directory> <receipt-sha256>",
  "probe-policy-check <catalog.json> <witness.json> [--history <history.json>]",
  "probe-policy-check --from-run <policy-directory> <policy-receipt-sha256>",
  "probe-policy-check-replay <run-directory> <receipt-sha256>",
  "probe-plan <catalog.json> <task.json> [--history <history.json>]",
  "probe-plan-from-check <check-directory> <check-receipt-sha256> <task.json>",
  "probe-observe <run-directory> <receipt-sha256> <answer.json>",
  "probe-audit <run-directory> <receipt-sha256> <checks.json> <references.json>",
  "probe-catalog-extend <audit-directory> <audit-receipt-sha256> <new-candidate-id>",
  "probe-catalog-extend-replay <run-directory> <receipt-sha256>",
  "probe-learn <run-directory> <receipt-sha256> <confirmation.json> [--history <history.json>]",
  "probe-replay <run-directory> <receipt-sha256>",
  "rule-fit <spec.json> <history.jsonl>",
  "rule-predict <fit-directory> <fit-sha256> <cases.jsonl>",
  "rule-update <fit-directory> <fit-sha256> <prediction-directory> <predictions-sha256> <reviews.jsonl> <reviews-sha256>",
  "text-route-fit <training.jsonl> [--context-policy <policy.json>]",
  "text-route-predict <fit-directory> <fit-sha256> <tickets.jsonl>",
  "text-route-update <fit-directory> <fit-sha256> <prediction-directory> <predictions-sha256> <labels.jsonl> <labels-sha256> [--retain-pending|--retain-requested]",
  "text-route-review-late <current-fit-directory> <current-fit-sha256> <prediction-directory> <predictions-sha256> <labels.jsonl> <labels-sha256>",
  "text-route-score <predictions.json> <predictions-sha256> <labels.jsonl> [--review-bounds]",
  "method-compare <protocol.json> <protocol-sha256> <observations.json> <observations-sha256> [--references <references.json> <references-sha256>] [--policy <policy.json> [--require-met]] [--coverage]",
  "reasoning-campaign <protocol.json>",
  "reasoning-campaign-replay <run-directory>",
];

async function printHelp(command?: string) {
  const { improvementUsage } = await import("./improvement-cli.ts");
  const prefix = "Usage: ta [--workspace <directory>]";
  const usages = [...commandUsage, ...improvementUsage];
  if (command !== undefined) {
    const matches = usages.filter((line) => line.split(" ")[0] === command);
    if (!matches.length) throw new Error(`Unknown command: ${command}. Run ta --help to list commands.`);
    const notes = command === "improvement-run" ? ["", "--strict exits 1 when a recorded baseline or candidate arm failed. The JSON receipt is still written."] : [];
    if (command === "benchmark") {
      notes.push("", "New archives use raw.json and projected.json for both inputs and answers.");
    }
    if (command === "u16-compile") {
      const { u16CompilerVersion } = await import("./u16-language.ts");
      notes.push("", `${u16CompilerVersion} emits freestanding C11 by default. Use linux-kernel for a Kbuild translation unit.`);
    }
    console.log([...matches.map((line) => `${prefix} ${line}`), ...notes].join("\n"));
    return;
  }
  console.log([
    `${prefix} <command>`, "", "Options", "  --help                  Show this command list.",
    "  --version               Print the package version.", "  --workspace <directory>  Select the workspace for commands that use it.",
    "", "Command help", "  ta help <command>", "  ta <command> --help", "", "Commands", ...usages.map((line) => `  ${line}`),
  ].join("\n"));
}

function printJson(value: unknown) {
  console.log(JSON.stringify(value, null, 2));
}

async function main() {
  const args = process.argv.slice(2);
  let workspace: string | undefined;
  if (args[0] === "--workspace") {
    args.shift();
    workspace = args.shift();
    if (!workspace || workspace.startsWith("--")) throw new Error("--workspace needs a directory.");
  }
  const [command, input, policyPath, extra, surplus] = args;
  if (command === "--version") {
    if (args.length !== 1) throw new Error("Usage: ta --version");
    console.log(await packageVersion());
    return;
  }
  if (command === "--help" || command === "help") {
    if (args.length > (command === "help" ? 2 : 1)) throw new Error("Usage: ta --help | ta help [command]");
    await printHelp(input);
    return;
  }
  if (command && args.length === 2 && input === "--help") {
    await printHelp(command);
    return;
  }
  if (command === "u16-compile") {
    const { compileU16 } = await import("./u16-language.ts");
    if (input === "--target" && (policyPath === "c11" || policyPath === "linux-kernel") && extra && args.length === 4) {
      process.stdout.write(await compileU16(extra, policyPath));
    } else if (input && input !== "--target" && args.length === 2) {
      process.stdout.write(await compileU16(input));
    } else throw new Error("Usage: ta u16-compile [--target <c11|linux-kernel>] <source.u16>");
    return;
  }
  if (command === "mcp") {
    if (!workspace || args.length !== 1) throw new Error("Usage: ta --workspace <directory> mcp");
    const { serveArtifactMcp } = await import("./artifact-mcp.ts");
    await serveArtifactMcp(await realpath(workspace), await packageVersion(), process.stdin, process.stdout);
    return;
  }
  const project = await realpath(workspace ? resolve(workspace) : fromSource ? packageRoot : process.cwd());
  const workspaceProjector = join(project, "src", "project-observations.ts");
  const useWorkspaceSource = workspace !== undefined && existsSync(workspaceProjector);
  const assets = useWorkspaceSource ? project : packageRoot;
  const activePolicy = join(assets, "policy.json");
  if (command?.startsWith("improvement-")) {
    const { runImprovementCommand } = await import("./improvement-cli.ts");
    const result = await runImprovementCommand(project, args, activePolicy);
    printJson(result);
    if ("status" in result && (result.status === "blocked" || result.status === "no-candidate")) process.exitCode = 1;
    if ("status" in result && result.status === "invalid") process.exitCode = 2;
  } else if (command === "measurement-calibrate" && args.length === 2) {
    const { calibrateMeasurement } = await import("./measurement-calibration.ts");
    printJson(await calibrateMeasurement(project,input));
  } else if (command === "measurement-update" && args.length === 4) {
    const { updateMeasurement } = await import("./measurement-calibration.ts");
    printJson(await updateMeasurement(project,input,policyPath,extra));
  } else if (command === "measurement-decide" && (args.length === 4 || (args.length === 7 && surplus === "--intake"))) {
    const { decideMeasurement } = await import("./measurement-calibration.ts");
    const intake = surplus === "--intake" ? {path:args[5],sha256:args[6]} : undefined;
    printJson(await decideMeasurement(project,input,policyPath,extra,intake));
  } else if (command === "measurement-replay" && args.length === 3) {
    const { replayMeasurement } = await import("./measurement-calibration.ts");
    printJson(await replayMeasurement(input,policyPath));
  } else if (command === "measurement-review" && args.length === 4) {
    const { reviewMeasurement } = await import("./measurement-review.ts");
    printJson(await reviewMeasurement(project,input,policyPath,extra));
  } else if (command === "measurement-review-replay" && args.length === 3) {
    const { replayMeasurementReview } = await import("./measurement-review.ts");
    printJson(await replayMeasurementReview(input,policyPath));
  } else if (command === "measurement-update-from-review" && args.length === 5) {
    const { learnFromMeasurementReview } = await import("./measurement-review.ts");
    printJson(await learnFromMeasurementReview(project,input,policyPath,extra,surplus));
  } else if (command === "field-map-catalog" &&
      (args.length === 2 || (args.length === 3 && policyPath === "--synthesize-marker"))) {
    const { buildFieldCatalog } = await import("./field-map-catalog.ts");
    printJson(await buildFieldCatalog(project,input,policyPath === "--synthesize-marker"));
  } else if (command === "field-map-catalog-replay" && args.length === 3) {
    const { replayFieldCatalog } = await import("./field-map-catalog.ts");
    printJson(await replayFieldCatalog(input,policyPath));
  } else if (command === "field-map-plan" && args.length === 2) {
    const { startFieldMap } = await import("./field-map-archive.ts");
    printJson(await startFieldMap(project, input));
  } else if ((command === "field-map-observe" || command === "field-map-audit") && args.length === 4) {
    const { extendFieldMap } = await import("./field-map-archive.ts");
    printJson(await extendFieldMap(project, input, policyPath, extra, command === "field-map-audit"));
  } else if (command === "field-map-replay" && args.length === 3) {
    const { replayFieldMap } = await import("./field-map-archive.ts");
    printJson(await replayFieldMap(input, policyPath));
  } else if (command === "workflow-notices" && args.length === 4) {
    const { compileWorkflowNotices } = await import("./workflow-notices.ts");
    const result = await compileWorkflowNotices(project, input, policyPath, extra);
    printJson(result);
    if (result.status === "blocked") process.exitCode = 1;
  } else if (command === "workflow-notices-replay" && args.length === 3) {
    const { replayWorkflowNotices } = await import("./workflow-notices.ts");
    printJson(await replayWorkflowNotices(input, policyPath));
  } else if ((command === "probe-policy" || command === "probe-policy-fit")
      && (args.length === 2 || (args.length === 4 && policyPath === "--history"))) {
    const { generateProbePolicy } = await import("./probe-policy.ts");
    printJson(await generateProbePolicy(project, input, extra, command === "probe-policy-fit" ? "fit" : "exact"));
  } else if (command === "probe-policy-replay" && args.length === 3) {
    const { replayProbePolicy } = await import("./probe-policy.ts");
    printJson(await replayProbePolicy(input, policyPath));
  } else if (command === "probe-policy-check" && input === "--from-run" && args.length === 4) {
    const { checkGeneratedPolicy } = await import("./probe-witness.ts");
    printJson(await checkGeneratedPolicy(project, policyPath, extra));
  } else if (command === "probe-policy-check" && input !== "--from-run" && (args.length === 3 || (args.length === 5 && extra === "--history"))) {
    const { checkProbePolicy } = await import("./probe-witness.ts");
    printJson(await checkProbePolicy(project, input, policyPath, surplus));
  } else if (command === "probe-policy-check-replay" && args.length === 3) {
    const { replayCheckedPolicy } = await import("./probe-witness.ts");
    printJson(await replayCheckedPolicy(input, policyPath));
  } else if (command === "probe-plan" && (args.length === 3 || (args.length === 5 && extra === "--history"))) {
    const { startProbe } = await import("./probe-session.ts");
    printJson(await startProbe(project, input, policyPath, surplus));
  } else if (command === "probe-plan-from-check" && args.length === 4) {
    const { startCheckedProbe } = await import("./probe-session.ts");
    printJson(await startCheckedProbe(project, input, policyPath, extra));
  } else if (command === "probe-observe" && args.length === 4) {
    const { observeProbe } = await import("./probe-session.ts");
    printJson(await observeProbe(project, input, policyPath, extra));
  } else if (command === "probe-audit" && args.length === 5) {
    const { auditProbe } = await import("./probe-session.ts");
    printJson(await auditProbe(project, input, policyPath, extra, surplus));
  } else if (command === "probe-catalog-extend" && args.length === 4) {
    const { extendProbeCatalog } = await import("./probe-catalog-extension.ts");
    printJson(await extendProbeCatalog(project, input, policyPath, extra));
  } else if (command === "probe-catalog-extend-replay" && args.length === 3) {
    const { replayCatalogExtension } = await import("./probe-catalog-extension.ts");
    printJson(await replayCatalogExtension(input, policyPath));
  } else if (command === "probe-learn" && (args.length === 4 || (args.length === 6 && surplus === "--history"))) {
    const { learnProbe } = await import("./probe-session.ts");
    printJson(await learnProbe(project, input, policyPath, extra, args[5]));
  } else if (command === "probe-replay" && args.length === 3) {
    const { replayProbe } = await import("./probe-session.ts");
    printJson(await replayProbe(input, policyPath));
  } else if (command === "rule-fit" && args.length === 3) {
    const { fitLearnedRule } = await import("./learned-rule.ts");
    printJson(await fitLearnedRule(project, input, policyPath));
  } else if (command === "rule-predict" && args.length === 4) {
    const { predictLearnedRule } = await import("./learned-rule.ts");
    printJson(await predictLearnedRule(project, input, policyPath, extra));
  } else if (command === "rule-update" && args.length === 7) {
    const { updateLearnedRule } = await import("./learned-rule.ts");
    const result = await updateLearnedRule(project, input, policyPath, extra, surplus, args[5], args[6]);
    printJson(result);
    if ("status" in result && result.status === "reviews-recorded") process.exitCode = 1;
  } else if (command === "method-compare" && args.length >= 5) {
    const { compareMethods } = await import("./method-compare.ts");
    let references: { path: string; sha256: string } | undefined;
    let adoptionPolicy: string | undefined;
    let requireMet = false;
    let coverage = false;
    for (let i = 5; i < args.length;) {
      const flag = args[i++];
      if (flag === "--references" && !references && i + 1 < args.length) {
        references = { path: args[i++], sha256: args[i++] };
      } else if (flag === "--policy" && adoptionPolicy === undefined && i < args.length) {
        adoptionPolicy = args[i++];
      } else if (flag === "--require-met" && !requireMet) {
        requireMet = true;
      } else if (flag === "--coverage" && !coverage) {
        coverage = true;
      } else throw new Error("Invalid method-compare options. Run ta help method-compare.");
    }
    if (requireMet && adoptionPolicy === undefined) throw new Error("--require-met needs a registered adoption policy.");
    const report = await compareMethods(input, policyPath, extra, surplus, { referenceFile: references, policyPath: adoptionPolicy, coverage });
    printJson(report);
    if (requireMet && report.decision?.status !== "met") process.exitCode = 1;
  } else if (command === "text-route-fit" && (args.length === 2 || (args.length === 4 && policyPath === "--context-policy"))) {
    const { fitTextRoutes, parseTextRouteContextPolicy } = await import("./text-route.ts");
    let contextPolicy;
    if (extra !== undefined) {
      const { readBounded } = await import("./local-archive.ts");
      const { decodeUniqueJson } = await import("./workflow-notice-json.ts");
      contextPolicy = parseTextRouteContextPolicy(decodeUniqueJson(await readBounded(extra, 4096), "text route context policy"));
    }
    printJson(await fitTextRoutes(project, input, contextPolicy));
  } else if (command === "text-route-predict" && args.length === 4) {
    const { predictTextRoutes } = await import("./text-route.ts");
    printJson(await predictTextRoutes(project, input, policyPath, extra));
  } else if (command === "text-route-update" && (args.length === 7 || (args.length === 8 && ["--retain-pending", "--retain-requested"].includes(args[7])))) {
    const { updateTextRoutes } = await import("./text-route.ts");
    const retention = args[7] === "--retain-requested" ? "requested" : args[7] === "--retain-pending";
    printJson(await updateTextRoutes(project, input, policyPath, extra, surplus, args[5], args[6], retention));
  } else if (command === "text-route-review-late" && args.length === 7) {
    const { applyLateTextRouteReviews } = await import("./text-route.ts");
    const review = await applyLateTextRouteReviews(project, input, policyPath, extra, surplus, args[5], args[6]);
    printJson(review);
    if ("status" in review && review.status === "reviews-recorded") process.exitCode = 1;
  } else if (command === "text-route-score" && (args.length === 4 || (args.length === 5 && surplus === "--review-bounds"))) {
    const { scoreTextRoutes } = await import("./text-route-score.ts");
    printJson(await scoreTextRoutes(input, policyPath, extra, surplus === "--review-bounds"));
  } else if (command === "int8-linear-trial" && input && (args.length === 2 || (args.length === 4 && policyPath === "--optimize-for"))) {
    const { runInt8LinearTrial } = await import("./int8-linear-trial.ts");
    const result = await runInt8LinearTrial(project, input, extra);
    printJson(result);
    if (result.report.status === "failed") process.exitCode = 1;
  } else if (command === "int8-linear-replay" && input && policyPath && args.length === 3) {
    const { replayInt8LinearTrial } = await import("./int8-linear-trial.ts");
    const result = await replayInt8LinearTrial(input, policyPath);
    printJson(result);
    if (result.report.status === "failed") process.exitCode = 1;
  } else if (command === "int8-network-probes" && args.length === 3) {
    const { exportInt8Probes } = await import("./int8-network-probes.ts");
    printJson(await exportInt8Probes(project, input, policyPath));
  } else if (command === "int8-network-probes-replay" && args.length === 3) {
    const { replayInt8Probes } = await import("./int8-network-probes.ts");
    printJson(await replayInt8Probes(input, policyPath));
  } else if (command === "int8-network-compile" && args.length === 2) {
    const { generateInt8Network } = await import("./int8-network-archive.ts");
    const result = await generateInt8Network(project, input);
    printJson(result);
    if (result.report.status !== "passed") process.exitCode = 1;
  } else if (command === "int8-network-replay" && args.length === 3) {
    const { replayInt8Network } = await import("./int8-network-archive.ts");
    const result = await replayInt8Network(input, policyPath);
    printJson(result);
    if (result.report.status !== "passed") process.exitCode = 1;
  } else if (command === "int8-linear-synthesize" && args.length === 3) {
    const { synthesizeInt8Trial } = await import("./int8-synthesis-archive.ts");
    const result = await synthesizeInt8Trial(project, input, policyPath);
    printJson(result);
    if (result.report.status === "trial-failed") process.exitCode = 1;
  } else if (command === "int8-linear-synthesis-replay" && args.length === 4) {
    const { replayInt8Synthesis } = await import("./int8-synthesis-archive.ts");
    printJson(await replayInt8Synthesis(input, policyPath, extra));
  } else if (command === "int8-linear-measure" && input && policyPath && extra && args.length === 4) {
    const { measureInt8Linear } = await import("./int8-linear-measure.ts");
    const result = await measureInt8Linear(project, input, policyPath, extra);
    printJson(result);
    if (result.report.status === "failed") process.exitCode = 1;
  } else if (command === "int8-linear-measure-audit" && input && policyPath && extra && args.length === 4) {
    const { auditInt8LinearMeasurement } = await import("./int8-linear-measure-audit.ts");
    printJson(await auditInt8LinearMeasurement(input, policyPath, extra));
  } else if (command === "u16-trial" && input && policyPath && extra && surplus === undefined) {
    const { runU16Trial } = await import("./u16-trial.ts");
    const result = await runU16Trial(project, input, policyPath, extra);
    printJson(result);
    if (result.report.status === "rejected") process.exitCode = 1;
  } else if (command === "u16-trial-replay" && input && policyPath === undefined) {
    const { replayU16Trial } = await import("./u16-trial.ts");
    const result = await replayU16Trial(input);
    printJson(result);
    if (result.report.status === "rejected") process.exitCode = 1;
  } else if ((command === "reasoning-campaign" || command === "reasoning-campaign-replay") && input && policyPath === undefined) {
    const { runReasoningCampaign, replayReasoningCampaign } = await import("./reasoning-campaign.ts");
    const result = command === "reasoning-campaign" ? await runReasoningCampaign(project, input) : await replayReasoningCampaign(input);
    printJson(result);
    if (result.report.summary.outcome === "not-demonstrated") process.exitCode = 1;
  } else if (command === "artifact-capabilities" && input === undefined) {
    const { artifactCapabilities } = await import("./artifact-capture.ts");
    printJson(await artifactCapabilities());
  } else if (command === "native-call-graph" && (args.length === 5 || args.length === 6)) {
    const { readNativeCallGraph } = await import("./native-evidence-query.ts");
    if (!/^\d+$/.test(surplus)) throw new Error("Depth must be an integer from 0 through 32.");
    if (args[5] !== undefined && !/^\d+$/.test(args[5])) throw new Error("Use a nonnegative integer site budget.");
    printJson(await readNativeCallGraph(input, policyPath, extra, Number(surplus), args[5] === undefined ? undefined : Number(args[5])));
  } else if (command === "native-integer-behavior" && args.length === 3) {
    const { readIntegerBehavior } = await import("./native-evidence-query.ts");
    printJson(await readIntegerBehavior(input, policyPath));
  } else if (command === "native-xrefs" && (args.length === 2 || args.length === 4)) {
    const { readNativeReferences } = await import("./native-references.ts");
    printJson(await readNativeReferences(input, policyPath, extra));
  } else if (command === "artifact-capture" && input && policyPath && extra === undefined) {
    const { captureArtifact } = await import("./artifact-capture.ts");
    const { runDirectory, capture } = await captureArtifact(project, input, policyPath);
    printJson({ runDirectory, capture });
  } else if (command === "artifact-enroll" && input && policyPath && extra === undefined) {
    const { enrollArtifact } = await import("./artifact-capture.ts");
    printJson(await enrollArtifact(project, input, policyPath));
  } else if (command === "artifact-compare" && input && policyPath && extra === undefined) {
    const { compareArtifactCapture } = await import("./artifact-comparison.ts");
    printJson(await compareArtifactCapture(project, input, policyPath));
  } else if (command === "artifact-compare-replay" && input && policyPath === undefined) {
    const { replayArtifactComparison } = await import("./artifact-comparison.ts");
    printJson(await replayArtifactComparison(input));
  } else if (command === "artifact-replay" && input && policyPath === undefined) {
    const { readArtifactCapture } = await import("./artifact-capture.ts");
    const { runDirectory, capture } = await readArtifactCapture(input);
    printJson({ runDirectory, capture });
  } else if (command === "rebuild-web" && input && extra === undefined) {
    const { buildWeb } = await import("./web-rebuild.ts");
    printJson(await buildWeb(project, input, policyPath));
  } else if (command === "rebuild-web-check" && input && policyPath && extra === undefined) {
    const { checkWeb } = await import("./web-rebuild.ts");
    const report = await checkWeb(input, policyPath);
    printJson(report);
    if (report.status === "not-passed") process.exitCode = 1;
  } else if (command === "rebuild-web-replay" && input && policyPath === undefined) {
    const { replayWeb } = await import("./web-rebuild.ts");
    printJson(await replayWeb(input));
  } else if (command === "logic-trial" && input && policyPath === undefined) {
    const { runLogicTrial } = await import("./logic-trial.ts");
    const result = await runLogicTrial(input);
    printJson(result);
    if (result.status === "rejected") process.exitCode = 1;
  } else if (command === "logic-export-rtl" && input && policyPath === undefined) {
    const { exportLogicRtl } = await import("./rtl-export.ts");
    const result = await exportLogicRtl(project, input);
    printJson(result);
    if (result.status === "rejected") process.exitCode = 1;
  } else if (command === "logic-rtl-replay" && input && policyPath === undefined) {
    const { replayLogicRtl } = await import("./rtl-export.ts");
    printJson(await replayLogicRtl(input));
  } else if (command === "rtl-state-trial" && input && policyPath === undefined) {
    const { trialRtlState } = await import("./rtl-state.ts");
    const result = await trialRtlState(project, input);
    printJson(result);
    if (result.status === "rejected") process.exitCode = 1;
  } else if (command === "rtl-state-replay" && input && policyPath === undefined) {
    const { replayRtlState } = await import("./rtl-state.ts");
    printJson(await replayRtlState(input));
  } else if (command === "analyze" && input && extra === undefined) {
    const released = policyPath === undefined
      ? await (await import("./release.ts")).analyzeReleased(project, input)
      : undefined;
    if (released) {
      printJson(released);
      return;
    }
    const analyzer = createAnalyzer();
    const policy = await readPolicy(policyPath ?? activePolicy);
    const analysis = useWorkspaceSource
      ? await subprocessProjector(await readFile(workspaceProjector, "utf8"))(await analyzer.observe(input), policy)
      : await analyzer.analyze(input, policy);
    printJson(analysis);
  } else if (command === "evaluate" && input && extra === undefined) {
    const baseline = await readPolicy(policyPath ?? activePolicy);
    const candidate = await readPolicy(input);
    const report = await compare(join(assets, "fixtures"), baseline, candidate);
    printJson(report);
    process.exitCode = report.eligible ? 0 : report.valid ? 1 : 2;
  } else if (command === "iterate" && policyPath === undefined) {
    let source: CandidateSource = { kind: "enumerated-policy" };
    if (input === "--codex") source = { kind: "codex-cli" };
    else if (input !== undefined) source = { kind: "supplied-policy", path: input };
    const report = await iterate(project, source, assets);
    printJson(report);
    if (report.status === "invalid") process.exitCode = 2;
    if (report.status === "rejected") process.exitCode = 1;
  } else if (command === "code-trial" && input && policyPath && surplus === undefined) {
    const report = await iterateCode(project, input, policyPath, extra ?? activePolicy, assets);
    printJson(report);
    if (report.status === "invalid") process.exitCode = 2;
    if (report.status === "rejected") process.exitCode = 1;
  } else if (command === "engine-trial" && input && extra === undefined) {
    const { runEngineTrial } = await import("./engine-trial.ts");
    const report = await runEngineTrial(project, input, {
      fixtures: join(assets, "fixtures"), policy: activePolicy,
      ...(policyPath === undefined ? {} : { repetitions: Number(policyPath) }),
    });
    printJson(report);
    if (report.status === "mismatch") process.exitCode = 1;
  } else if (
    command === "strategy-trial" && policyPath === undefined && (input === undefined || input === "--codex")
  ) {
    const { runStrategyTrial } = await import("./strategy-trial.ts");
    printJson(await runStrategyTrial(project, input === "--codex" ? "codex" : "fixture"));
  } else if (command === "strategy-init" && input === undefined) {
    const { initializeStrategy } = await import("./strategy-release.ts");
    printJson(await initializeStrategy(project));
  } else if (command === "strategy-status" && input === undefined) {
    const { readActiveStrategy } = await import("./strategy-release.ts");
    printJson(await readActiveStrategy(project) ?? { releaseId: null, parentReleaseId: null, strategy: null });
  } else if (command === "strategy-next" && policyPath === undefined) {
    const { qualifyStrategySuccessor } = await import("./strategy-campaign.ts");
    printJson(await qualifyStrategySuccessor(project, { fixtures: join(assets, "fixtures", "strategy-campaign"), previous: input }));
  } else if (command === "strategy-promote" && input && policyPath === undefined) {
    const [{ verifyStrategyQualification }, { promoteStrategy }] = await Promise.all([
      import("./strategy-campaign.ts"), import("./strategy-release.ts"),
    ]);
    const verified = await verifyStrategyQualification(project, input, { fixtures: join(assets, "fixtures", "strategy-campaign") });
    printJson(await promoteStrategy(project, verified));
  } else if (command === "strategy-rollback" && input === undefined) {
    const { readActiveStrategy, rollbackStrategy } = await import("./strategy-release.ts");
    const active = await readActiveStrategy(project);
    if (!active) throw new Error("No active TA strategy to roll back.");
    printJson(await rollbackStrategy(project, active.releaseId));
  } else if (command === "strategy-restore" && input && policyPath === undefined) {
    const { readActiveStrategy, restoreStrategy } = await import("./strategy-release.ts");
    const active = await readActiveStrategy(project);
    if (!active) throw new Error("No active TA strategy to restore from.");
    printJson(await restoreStrategy(project, active.releaseId, input));
  } else if (command === "strategy-validation" && input === undefined) {
    const { runStrategyValidation } = await import("./strategy-campaign.ts");
    printJson(await runStrategyValidation(project, { fixtures: join(assets, "fixtures", "strategy-campaign") }));
  } else if (
    command === "benchmark" && policyPath && surplus === undefined
    && (input === "prepare" || (input === "score" && extra === undefined))
  ) {
    const { prepareBenchmark, scoreBenchmark } = await import("./benchmark.ts");
    printJson(input === "prepare" ? await prepareBenchmark(project, policyPath, extra) : await scoreBenchmark(policyPath));
  } else if (command === "promotion-check" && input && policyPath) {
    const { checkPromotion } = await import("./promotion.ts");
    const decision = await checkPromotion(project, input, args.slice(2));
    printJson(decision);
    process.exitCode = decision.status === "ready" ? 0 : decision.status === "blocked" ? 1 : 2;
  } else if (command === "promote" && input && policyPath === undefined) {
    const { promoteRelease } = await import("./release.ts");
    printJson(await promoteRelease(project, input));
  } else if (command === "release-status" && input === undefined) {
    const { releaseStatus } = await import("./release.ts");
    printJson(await releaseStatus(project));
  } else if (command === "rollback" && input === undefined) {
    const { rollbackRelease } = await import("./release.ts");
    printJson(await rollbackRelease(project));
  } else if (command === "requalify" && input === undefined) {
    const { requalifyRelease } = await import("./release.ts");
    printJson(await requalifyRelease(project));
  } else if (command === "object-trial" && input && policyPath && extra === undefined) {
    const { archiveObjectTrial } = await import("./object-trial.ts");
    const result = await archiveObjectTrial(project, input, policyPath);
    printJson(result);
    process.exitCode = result.eligible ? 0 : result.valid ? 1 : 2;
  } else if (command === "replay" && input === "--archived-evidence" && policyPath && extra === undefined) {
    const { replayArchivedEvidence } = await import("./trial.ts");
    printJson(await replayArchivedEvidence(policyPath));
  } else if (command === "replay" && input && policyPath === undefined) {
    const { candidateSource } = JSON.parse(await readFile(join(input, "report.json"), "utf8"));
    if (candidateSource === "object") {
      const { replayObjectTrial } = await import("./object-trial.ts");
      printJson(await replayObjectTrial(input));
    } else {
      printJson(await replay(input));
    }
  } else {
    const usage = commandUsage.find((line) => line.split(" ")[0] === command);
    if (usage) throw new Error(`Usage: ta [--workspace <directory>] ${usage}`);
    if (command) throw new Error(`Unknown command: ${command}. Run ta --help to list commands.`);
    throw new Error("Usage: ta [--workspace <directory>] <command>. Run ta --help to list commands.");
  }
}

async function packageVersion() {
  const { version } = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  if (typeof version !== "string" || !version.trim() || /[\r\n]/u.test(version)) throw new Error("Invalid TA package version.");
  return version;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
});
