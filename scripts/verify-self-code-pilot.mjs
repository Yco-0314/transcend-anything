import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

import ts from "typescript";
import { runStagedPilotShadow } from "./pilot-staged.mjs";

const project = fileURLToPath(new URL("../", import.meta.url));
const reference = "51180936b577d64333885006fd4eaa725e12e60d";
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const json = (value) => JSON.stringify(value, null, 2) + "\n";
const git = (...args) => execFileSync("git", args, { cwd: project, encoding: "utf8" });
const readBlob = (path) => git("show", `${reference}:${path}`);

const tasks = [
  ["unknown-anchor", "protected", "scripts/verify-release.mjs"],
  ["reexport-anchor", "protected", "examples/report-formatter/entry.mjs"],
  ["relative-development", "development", "src/cli.ts"],
  ["relative-gate", "gate", "src/improvement-cli.ts"],
  ["node-development", "development", "test/improvement-governance.test.ts"],
  ["node-gate", "gate", "test/experiment-preflight.test.ts"],
  ["already-correct", "retention", "src/promotion.ts"],
  ["analyzer", "holdout", "src/analyze.ts"],
  ["artifact-reader", "holdout", "src/artifact-capture.ts"],
  ["benchmark", "holdout", "src/benchmark.ts"],
  ["improvement", "holdout", "src/improvement.ts"],
  ["release", "holdout", "src/release.ts"],
  ["domain-tests", "holdout", "test/improvement-domains.test.ts"],
  ["artifact-tests", "holdout", "test/artifact-capture.test.ts"],
  ["computed-target", "holdout", "scripts/verify-production-pilot.mjs"],
];
const rounds = [
  { development: "relative-development", gain: "relative-gate" },
  { development: "node-development", gain: "node-gate" },
];
// These historical checks are reserved for shadow qualification during staged replay.
const shadowByDevelopment = new Map([["relative-development", "artifact-reader"], ["node-development", "artifact-tests"]]);

// This control projects every literal target visible in the same evidence, under
// the same named-reexport policy. It is frozen before any development feedback.
const strongSource = `
export function run({ facts, policy }) {
  const edges = [];
  const unknowns = [];
  for (const link of facts.links) {
    if (link.kind === "dynamic-import") {
      if (link.specifier === null) unknowns.push({ file: link.file, reason: "dynamic-import-target", evidence: link.evidence });
      else edges.push(link);
    } else if (link.specifier !== null && link.imported !== null && (link.kind === "import" || policy.namedReexports)) {
      edges.push(link);
    }
  }
  return { provider: facts.provider, sourceEvidenceId: facts.sourceEvidenceId, edges, unknowns };
}
`;

function emitted(path, source) {
  if (!path.endsWith(".ts")) return source;
  const { compilerOptions: { rootDir: _root, outDir: _output, ...settings } } = JSON.parse(readBlob("tsconfig.build.json"));
  const { options, errors } = ts.convertCompilerOptionsFromJson(settings, project);
  assert.deepEqual(errors, []);
  // The owning package declares type=module. A virtual .mts filename gives
  // the isolated emitter the same ES-module mode without a package lookup.
  const result = ts.transpileModule(source, { compilerOptions: options,
    fileName: path.replace(/\.ts$/u, ".mts"), reportDiagnostics: true });
  assert.deepEqual(result.diagnostics, []);
  return result.outputText;
}

// Independent dev-only AST oracle. It reads exact emitted bytes and does not use
// the runtime TA provider, scanner, projector or scorer to derive expectations.
function expectedLinks(file, source) {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  assert.deepEqual(parsed.parseDiagnostics, []);
  const links = [];
  const sourceSha256 = sha256(source);
  function push(kind, specifier, imported, exported, node) {
    links.push({ kind, file, specifier, imported, exported, evidence: { sha256: sourceSha256,
      byteStart: Buffer.byteLength(source.slice(0, node.getStart(parsed))), byteEnd: Buffer.byteLength(source.slice(0, node.end)) } });
  }
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      let specifier = node.arguments[0];
      while (specifier && ts.isParenthesizedExpression(specifier)) specifier = specifier.expression;
      push("dynamic-import", specifier && ts.isStringLiteralLike(specifier) ? specifier.text : null, null, null, node);
    } else if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const clause = node.importClause;
      if (clause?.name) push("import", node.moduleSpecifier.text, "default", null, clause.name);
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const item of clause.namedBindings.elements) {
          push("import", node.moduleSpecifier.text, (item.propertyName ?? item.name).text, null, item);
        }
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)
      && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const item of node.exportClause.elements) {
        push("named-reexport", node.moduleSpecifier.text, (item.propertyName ?? item.name).text, item.name.text, item);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  return links;
}

async function prepare(directory) {
  await mkdir(directory);
  const frozen = [];
  const digests = new Set();
  for (const [id, role, origin] of tasks) {
    const source = readBlob(origin);
    const compiled = emitted(origin, source);
    const file = basename(origin).replace(/\.ts$/u, ".js");
    const emittedSha256 = sha256(compiled);
    assert.ok(!digests.has(emittedSha256), `Duplicate input ${origin}.`);
    digests.add(emittedSha256);
    const snapshot = join(directory, "inputs", id);
    await mkdir(snapshot, { recursive: true });
    await writeFile(join(snapshot, file), compiled, { flag: "wx" });
    frozen.push({ id, role, origin, file, originSha256: sha256(source), emittedSha256, links: expectedLinks(file, compiled) });
  }
  const seedSource = emitted("src/project-observations.ts", readBlob("src/project-observations.ts"))
    + "\nexport function run({ facts, policy }) { return projectObservations(facts, policy); }\n";
  const manifest = json({ reference, typescript: ts.version, rounds, policy: { namedReexports: true },
    artifacts: { seed: { entrypoint: "run", source: seedSource }, strongFixed: { entrypoint: "run", source: strongSource } },
    tasks: frozen });
  await writeFile(join(directory, "manifest.json"), manifest, { flag: "wx" });
  await writeFile(join(directory, "manifest.sha256"), sha256(manifest) + "\n", { flag: "wx" });
  return { manifestSha256: sha256(manifest), reference, tasks: frozen.length };
}

function expectedProjection(input, links) {
  const edges = links.filter(({ kind, specifier }) => specifier !== null
    && (kind !== "named-reexport" || input.policy.namedReexports));
  const unknowns = links.filter(({ kind, specifier }) => kind === "dynamic-import" && specifier === null)
    .map(({ file, evidence }) => ({ file, reason: "dynamic-import-target", evidence }));
  return { provider: input.facts.provider, sourceEvidenceId: input.facts.sourceEvidenceId, edges, unknowns };
}

async function run(directory, manifestSha256, workspace, installed, staged) {
  const raw = await readFile(join(directory, "manifest.json"));
  assert.equal(sha256(raw), manifestSha256, "Frozen manifest SHA-256 differs.");
  const manifest = JSON.parse(raw);
  assert.equal(manifest.reference, reference);
  const runtimeUrl = (name) => installed ? pathToFileURL(join(installed, "dist", `${name}.js`))
    : new URL(`../src/${name}.ts`, import.meta.url);
  const { prepareJavaScriptImprovement } = await import(runtimeUrl("improvement-javascript"));
  const { executeImprovement } = await import(runtimeUrl("improvement-domains"));
  const { initializeImprovement, observeImprovement, promoteImprovement, proposeGeneratedImprovement,
    readImprovementLedger, replayImprovement, runImprovement } = await import(runtimeUrl("improvement"));
  await mkdir(workspace);
  git("init", "-q", workspace);
  const policy = join(workspace, "policy.json");
  await writeFile(policy, json(manifest.policy), { flag: "wx" });
  const readTask = async ({ id, file, links, emittedSha256 }) => {
    const path = join(directory, "inputs", id);
    assert.equal(sha256(await readFile(join(path, file))), emittedSha256);
    const tick = performance.now();
    const result = await prepareJavaScriptImprovement(workspace, path, policy);
    assert.deepEqual(result.input.facts.links, links, `TA observations differ from the AST oracle on ${id}.`);
    return { ...result, expected: expectedProjection(result.input, links), captureMs: performance.now() - tick };
  };
  const started = performance.now();
  const object = "self-code";
  const { artifacts } = manifest;
  const tasksById = new Map(manifest.tasks.map((task) => [task.id, task]));
  const gates = [];
  for (const task of manifest.tasks.filter(({ role }) => role === "protected" || role === "gate")) {
    const { input, provenance, expected } = await readTask(task);
    gates.push({ id: task.id, input, provenance, expected, protected: task.role === "protected" });
  }
  const seed = (await initializeImprovement(workspace, object, { domain: "coding", artifact: artifacts.seed, cases: gates,
    ...(staged ? { profile: "production", gate: { minPairs: 1, minAgeMs: 0 } } : {}) })).release;
  let active = seed;
  const promotions = [];
  for (const { development, gain } of manifest.rounds) {
    const tick = performance.now();
    const { input, provenance, expected } = await readTask(tasksById.get(development));
    const recorded = await runImprovement(workspace, object, input, undefined, provenance);
    assert.equal(recorded.releaseId, active.id);
    assert.equal(recorded.baseline.status, "returned");
    assert.notDeepEqual(recorded.baseline.output, expected);
    await observeImprovement(workspace, object, recorded.id, {
      source: `frozen AST oracle ${development}`, baseline: { accepted: false, protectedPass: true }, expected,
    });
    const trial = await proposeGeneratedImprovement(workspace, object, 2);
    assert.deepEqual(trial.generation.developmentRuns, [recorded.id]);
    if (trial.status === "no-candidate") {
      promotions.push({ development, gain, trial, elapsedMs: performance.now() - tick });
      break;
    }
    assert.equal(trial.status, "ready");
    assert.deepEqual(trial.decision.gained, [gain]);
    assert.deepEqual(trial.decision.lost, []);
    assert.deepEqual(trial.decision.failedProtected, []);
    let shadow;
    if (staged) {
      const shadowId = shadowByDevelopment.get(development);
      const check = await readTask(tasksById.get(shadowId));
      const { run, rollout } = await runStagedPilotShadow(runtimeUrl, workspace, object, trial, shadowId, check.input);
      assert.notDeepEqual(run.baseline.output, check.expected);
      assert.deepEqual(run.candidate.output, check.expected);
      await observeImprovement(workspace, object, run.id, { source: `frozen AST oracle ${shadowId}`,
        baseline: { accepted: false, protectedPass: true }, candidate: { accepted: true, protectedPass: true }, expected: check.expected });
      assert.equal((await replayImprovement(workspace, object, run.id)).reproduced, true);
      shadow = { task: shadowId, provenance: check.provenance, runId: run.id, rollout };
    }
    const prior = active;
    active = (await promoteImprovement(workspace, object, trial.id)).release;
    assert.equal(active.parent, prior.id);
    if (shadow) assert.equal(active.rolloutId, shadow.rollout.stage.rolloutId);
    assert.equal((await replayImprovement(workspace, object, recorded.id)).reproduced, true);
    promotions.push({ development, gain, trial, parent: prior.id, release: active.id,
      replayedDevelopmentRun: recorded.id, ...(shadow ? { shadow } : {}),
      artifactSha256: sha256(json(active.artifact)), elapsedMs: performance.now() - tick });
  }
  let retention = { status: "prerequisite-not-met" };
  if (promotions.every(({ trial }) => trial.status === "ready")) {
    const tick = performance.now();
    const retained = manifest.tasks.find(({ role }) => role === "retention");
    const { input, provenance, expected } = await readTask(retained);
    const receipt = await runImprovement(workspace, object, input, undefined, provenance);
    assert.equal(receipt.releaseId, active.id);
    assert.equal(receipt.baseline.status, "returned");
    assert.deepEqual(receipt.baseline.output, expected);
    await observeImprovement(workspace, object, receipt.id, {
      source: `frozen AST oracle ${retained.id}`, baseline: { accepted: true, protectedPass: true }, expected,
    });
    const search = await proposeGeneratedImprovement(workspace, object, 2);
    assert.equal(search.status, "no-candidate");
    assert.deepEqual(search.generation.developmentRuns, []);
    assert.deepEqual(search.attempts, []);
    const { state } = await readImprovementLedger(workspace, object);
    assert.equal(state.active, active.id);
    assert.equal(state.trials.length, promotions.length);
    const retainedGates = [];
    for (const gate of gates) {
      assert.deepEqual(await executeImprovement("coding", active.artifact, gate.input), gate.expected);
      retainedGates.push(gate.id);
    }
    retention = { status: "abstained", task: retained.origin, runId: receipt.id, release: active.id,
      search, retainedGates, elapsedMs: performance.now() - tick };
  }
  const arms = { ...artifacts, learned: active.artifact };
  const armNames = Object.keys(arms);
  const comparisons = [];
  const usedForShadow = staged ? [...shadowByDevelopment.values()] : [];
  for (const [index, task] of manifest.tasks.filter(({ role, id }) => role === "holdout" && !usedForShadow.includes(id)).entries()) {
    const { input, expected, provenance, captureMs } = await readTask(task);
    const order = [...armNames.slice(index % armNames.length), ...armNames.slice(0, index % armNames.length)];
    const results = {};
    for (const arm of order) {
      const tick = performance.now();
      const output = await executeImprovement("coding", arms[arm], input);
      results[arm] = { passed: isDeepStrictEqual(output, expected), executionMs: performance.now() - tick,
        outputSha256: sha256(json(output)), missing: expected.edges.filter((edge) =>
          !output.edges.some((claim) => isDeepStrictEqual(claim, edge))).map(({ specifier }) => specifier) };
    }
    comparisons.push({ id: task.id, origin: task.origin, evidence: provenance, captureMs, order, results });
  }
  const totals = Object.fromEntries(armNames.map((arm) => [arm, { passed: comparisons.filter(({ results }) => results[arm].passed).length,
    executionMs: comparisons.reduce((total, { results }) => total + results[arm].executionMs, 0) }]));
  const paired = { bothPass: 0, learnedOnly: 0, strongOnly: 0, neitherPass: 0 };
  for (const { results: { learned, strongFixed } } of comparisons) {
    paired[learned.passed ? (strongFixed.passed ? "bothPass" : "learnedOnly") : (strongFixed.passed ? "strongOnly" : "neitherPass")]++;
  }
  const collectorFiles = ["improvement-generate", "improvement", "improvement-domains", "project-observations", "javascript-source", "javascript-syntax"];
  const collectorSources = await Promise.all(collectorFiles.map(async (id) => [id, await readFile(runtimeUrl(id))]));
  // Earlier installations predate these modules and keep their original source inventory.
  for (const id of ["javascript-collection-edits", "javascript-window-sites", "feedback-window-search", "feedback-window",
    "quality-required-feedback", "collection-search-history", "record-linkage-proposals", "record-linkage"]) {
    if (collectorSources.some(([, bytes]) => bytes.includes(`"./${id}.`))) collectorSources.push([id, await readFile(runtimeUrl(id))]);
  }
  const runtimeSources = Object.fromEntries(collectorSources.map(([id, bytes]) => [id, sha256(bytes)]));
  const result = { reference, manifestSha256, typescript: manifest.typescript, runtime: { node: process.version, platform: process.platform,
    architecture: process.arch, installation: installed ? "installed-package" : "source-checkout", sources: runtimeSources },
    scope: "Frozen TA repository sources, independent AST oracle, two repair rounds, one accepted no-op control, and final holdout excluded from ledger scoring.",
    staged, usedForShadow,
    versions: Object.fromEntries(armNames.map((arm) => [arm, sha256(json(arms[arm]))])), promotions, retention,
    holdout: { comparisons, totals, paired }, wallMs: performance.now() - started };
  await writeFile(join(workspace, "report.json"), json(result), { flag: "wx" });
  return { report: join(workspace, "report.json"), rounds: promotions.map(({ trial }) => trial.status), retention: retention.status, totals, paired };
}

const [command, ...args] = process.argv.slice(2);
const staged = args.at(-1) === "--staged";
if (staged) args.pop();
if (!(command === "prepare" && args.length === 1 && !staged) && !(command === "run" && [3, 4].includes(args.length))) {
  throw new Error("Use prepare <freeze-directory> or run <freeze-directory> <manifest-sha256> <new-workspace-directory> [installed-package-directory] [--staged].");
}
const [folder, sha, workspace, installed] = args;
const directory = resolve(folder);
const result = command === "prepare" ? await prepare(directory) : await run(directory, sha, resolve(workspace), installed && resolve(installed), staged);
process.stdout.write(json(result));
