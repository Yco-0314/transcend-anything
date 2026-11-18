import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const project = fileURLToPath(new URL("../", import.meta.url));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const verdict = (accepted) => ({ accepted, protectedPass: true });
const digest = ({ artifact }) => sha256(JSON.stringify(artifact));

export async function verifyProductionPilot(scratch, ta, installed) {
  const started = performance.now();
  const root = installed ?? project;
  const fixtures = join(root, "fixtures", "production-pilot");
  const workspace = join(scratch, "production-pilot");
  await mkdir(workspace);
  execFileSync("git", ["init", "--quiet", workspace]);

  const commands = {};
  function command(name, ...args) {
    commands[name] ??= { calls: 0, elapsedMs: 0 };
    const start = performance.now();
    const result = ta(["--workspace", workspace, name, ...args]);
    commands[name].calls += 1;
    commands[name].elapsedMs += performance.now() - start;
    assert.equal(result.status, 0, result.stderr || result.error?.message || result.stdout);
    return JSON.parse(result.stdout);
  }
  async function snapshot(name, value) {
    const path = join(scratch, `${name}.json`);
    await writeFile(path, JSON.stringify(value), { flag: "wx" });
    return path;
  }
  const coding = await readJson(join(fixtures, "coding.json"));
  const routing = await readJson(join(fixtures, "workflow.json"));
  const codeIds = new Set();
  const sourceDigests = new Set();
  for (const sample of coding.samples) {
    assert.ok(!codeIds.has(sample.id));
    codeIds.add(sample.id);
    sample.directory = join(fixtures, "ta-authored", sample.id);
    for (const file of sample.files) {
      assert.ok(!sourceDigests.has(file.sha256), `Reused fixture bytes for ${sample.id}`);
      sourceDigests.add(file.sha256);
      assert.equal(sha256(await readFile(join(sample.directory, basename(file.path)))), file.sha256);
    }
  }
  for (const field of ["id", "input"]) {
    assert.equal(new Set(routing.tickets.map((ticket) => JSON.stringify(ticket[field]))).size, routing.tickets.length);
  }

  const codeById = new Map(coding.samples.map((sample) => [sample.id, sample]));
  const workflowById = new Map(routing.tickets.map((ticket) => [ticket.id, ticket]));
  const runtime = (name) => join(root, installed ? "dist" : "src", name + (installed ? ".js" : ".ts"));
  const text = await readFile(runtime("project-observations"), "utf8");
  const startSource = (installed ? text : stripTypeScriptTypes(text).replace(/^import type[^\n]*\n/u, ""))
    + "\nexport function run({ facts, policy }) { return projectObservations(facts, policy); }\n";
  const startCode = { entrypoint: "run", source: startSource };
  const fixedCode = { entrypoint: "run", source: `
    export function run({ facts, policy }) {
      const edges = [];
      const unknowns = [];
      for (const link of facts.links) {
        const { kind, file, specifier, imported, evidence } = link;
        if (kind === "dynamic-import" && specifier === null) {
          unknowns.push({ file, reason: "dynamic-import-target", evidence });
        } else if (specifier !== null && (kind === "dynamic-import"
          || (imported !== null && (kind !== "named-reexport" || policy.namedReexports)))) {
          edges.push(link);
        }
      }
      return { provider: facts.provider, sourceEvidenceId: facts.sourceEvidenceId, edges, unknowns };
    }` };
  const urgent = { when: { priority: "urgent" }, then: { queue: "urgent" } };
  const startRules = { defaultQueue: "general", rules: [urgent] };
  const fixedRules = { ...startRules, rules: [
    urgent,
    { when: { topic: "order", hasOrderId: true }, then: { queue: "orders" } },
    { when: { topic: "order" }, then: { followUp: "Please provide the order or transaction reference." } },
  ] };

  function codingExpected(sample, { facts, policy }, provenance) {
    assert.equal(facts.sourceEvidenceId, provenance.evidenceId);
    assert.match(provenance.artifactSha256, /^[a-f0-9]{64}$/u);
    const dynamic = facts.links.filter(({ kind }) => kind === "dynamic-import");
    assert.deepEqual(dynamic.map(({ specifier }) => specifier).sort(), [...sample.expectedDynamicSpecifiers].sort(),
      `TA evidence disagrees with the source annotations for ${sample.id}`);
    for (const { evidence } of facts.links) {
      assert.ok(sample.files.some((file) => file.sha256 === evidence.sha256));
    }
    const edges = facts.links.filter(({ kind, specifier, imported }) => specifier !== null
      && (kind === "dynamic-import" || ((kind !== "named-reexport" || policy.namedReexports) && imported !== null)));
    const unknowns = dynamic.filter(({ specifier }) => specifier === null)
      .map(({ file, evidence }) => ({ file, reason: "dynamic-import-target", evidence }));
    if (sample.role === "protected") {
      assert.ok(edges.some(({ specifier, imported }) => specifier === "./local-label.js" && imported === "label"));
      assert.equal(unknowns.length, 1);
    }
    return { provider: facts.provider, sourceEvidenceId: facts.sourceEvidenceId, edges, unknowns };
  }

  const captureStarted = performance.now();
  const { prepareJavaScriptImprovement } = await import(pathToFileURL(runtime("improvement-javascript")).href);
  const suiteSamples = coding.samples.filter(({ role }) => role === "protected" || role === "gate");
  const codingCases = [];
  for (const sample of suiteSamples) {
    const { input, provenance } = await prepareJavaScriptImprovement(workspace, sample.directory, join(root, "policy.json"));
    codingCases.push({ id: sample.id, input, expected: codingExpected(sample, input, provenance), provenance, protected: sample.role === "protected" });
  }
  const suiteCaptureMs = performance.now() - captureStarted;
  const workflowCases = routing.tickets.filter(({ role }) => role === "protected" || role === "gate")
    .map(({ id, input, expected, role }) => ({ id, input, expected, protected: role === "protected" }));

  const plans = [
    {
      domain: "coding", cases: codingCases, start: startCode, fixed: fixedCode,
      rounds: [
        ["relative-dev", "relative-gate"],
        ["package-dev", "package-gate"],
        ["node-dev", "node-gate"],
      ],
      holdout: coding.samples.filter(({ role }) => role === "holdout").map(({ id }) => id),
      async run(object, id, trial) {
        const sample = codeById.get(id);
        const receipt = command("improvement-analyze", object, sample.directory, ...(trial ? [trial] : []));
        return { receipt, expected: codingExpected(sample, receipt.input, receipt.provenance) };
      },
    },
    {
      domain: "workflow", cases: workflowCases, start: startRules, fixed: fixedRules,
      gate: { minPairs: 1, minAgeMs: 0 },
      rounds: [
        ["reference-missing-dev", "reference-missing-gate", "reference-missing-shadow"],
        ["reference-present-dev", "reference-present-gate", "reference-present-shadow"],
      ],
      holdout: routing.tickets.filter(({ role }) => role === "holdout").map(({ id }) => id),
      async run(object, id, trial) {
        const { input, expected } = workflowById.get(id);
        const path = await snapshot(object + "-" + id, input);
        return { receipt: command("improvement-run", object, path, ...(trial ? [trial] : [])), expected };
      },
    },
  ];

  const results = {};
  for (const { domain, cases, start, fixed, rounds, holdout, run, gate } of plans) {
    const seed = command("improvement-init", domain, await snapshot(domain + "-spec",
      { domain, artifact: start, cases, ...(gate ? { gate } : {}) })).release;
    const fixedArms = { seed: start, strongFixed: fixed };
    for (const [arm, artifact] of Object.entries(fixedArms)) {
      command("improvement-init", domain + "-" + arm.toLowerCase(), await snapshot(domain + "-" + arm + "-spec",
        { domain, artifact, cases }));
    }

    const generations = [];
    let active = seed;
    for (const [devId, gateId, shadowId] of rounds) {
      const { receipt: dev, expected } = await run(domain, devId);
      assert.equal(dev.releaseId, active.id);
      assert.equal(dev.baseline.status, "returned");
      assert.notDeepEqual(dev.baseline.output, expected);
      command("improvement-feedback", domain, dev.id, await snapshot(domain + "-" + devId + "-review",
        { source: "production pilot annotation " + devId, baseline: verdict(false), expected }));
      const trial = command("improvement-propose", domain, "--budget", "2");
      assert.equal(trial.parent, active.id);
      assert.equal(trial.status, "ready");
      assert.deepEqual(trial.developmentRuns, [dev.id]);
      assert.ok(trial.generation);
      assert.deepEqual(trial.decision.gained, [gateId]);
      assert.deepEqual(trial.decision.lost, []);
      assert.deepEqual(trial.decision.failedProtected, []);
      let shadowReport;
      if (shadowId) {
        const { receipt: shadow, expected: shadowExpected } = await run(domain, shadowId, trial.id);
        assert.equal(shadow.baseline.status, "returned");
        assert.equal(shadow.candidate.status, "returned");
        assert.notDeepEqual(shadow.baseline.output, shadowExpected);
        assert.deepEqual(shadow.candidate.output, shadowExpected);
        command("improvement-feedback", domain, shadow.id, await snapshot(domain + "-" + shadowId + "-review",
          { source: "production pilot annotation " + shadowId, baseline: verdict(false), candidate: verdict(true) }));
        shadowReport = { id: shadowId, run: shadow.id, evidence: shadow.provenance };
      }
      const { release } = command("improvement-promote", domain, trial.id);
      assert.equal(release.parent, active.id);
      assert.notEqual(digest(release), digest(active));
      generations.push({ parent: active.id, release: release.id, trial: trial.id, artifactSha256: digest(release),
        gain: gateId, development: { id: devId, run: dev.id, evidence: dev.provenance },
        ...(shadowReport ? { shadow: shadowReport } : {}),
        generation: trial.generation, search: trial.search });
      active = release;
    }

    const protectedRetention = [];
    for (const { id } of cases.filter(({ protected: guard }) => guard)) {
      const { receipt, expected } = await run(domain, id);
      assert.equal(receipt.releaseId, active.id);
      assert.equal(receipt.baseline.status, "returned", receipt.baseline.error);
      assert.deepEqual(receipt.baseline.output, expected, `Protected behavior changed in ${id}.`);
      protectedRetention.push({ id, run: receipt.id, passed: true, evidence: receipt.provenance });
    }

    // Final evaluation inputs are captured after every promotion and the protected recheck.
    const evaluation = [];
    for (const id of holdout) {
      const { receipt, expected } = await run(domain, id);
      assert.equal(receipt.releaseId, active.id);
      const inputPath = await snapshot(domain + "-" + id + "-frozen", receipt.input);
      const arms = { learned: receipt.baseline };
      for (const arm of Object.keys(fixedArms)) {
        arms[arm] = command("improvement-run", domain + "-" + arm.toLowerCase(), inputPath).baseline;
      }
      const scores = Object.fromEntries(Object.entries(arms).map(([arm, result]) => {
        assert.equal(result.status, "returned", result.error);
        return [arm, { passed: isDeepStrictEqual(result.output, expected), executionMs: result.elapsedMs,
          ...(domain === "coding" ? { missingSpecifiers: expected.edges.filter((edge) =>
            !result.output.edges.some((projected) => isDeepStrictEqual(edge, projected))).map(({ specifier }) => specifier) } : {}) }];
      }));
      assert.ok(scores.strongFixed.passed, id);
      assert.ok(scores.learned.passed, id);
      evaluation.push({ id, scores, evidence: receipt.provenance });
    }
    const totals = Object.fromEntries(["seed", "strongFixed", "learned"].map((arm) => [
      arm, { passed: evaluation.filter(({ scores }) => scores[arm].passed).length,
        executionMs: evaluation.reduce((sum, { scores }) => sum + scores[arm].executionMs, 0) },
    ]));
    results[domain] = { seed: { release: seed.id, artifactSha256: digest(seed) }, generations, protectedRetention, holdout: { evaluation, totals } };
  }

  return {
    mode: installed ? "installed-cli-offline" : "source-cli-offline",
    sources: { coding: { origin: coding.origin, holdoutScope: "historical regression",
      samples: coding.samples.map(({ id, role, files, expectedDynamicSpecifiers }) => ({ id, role, files, expectedDynamicSpecifiers })) },
      workflow: { evidence: routing.evidence, reference: routing.reference } },
    comparison: "The unmodified seed and a frozen manual policy for each domain use the same final holdout inputs. The coding policy projects every observed literal. The workflow policy encodes the reference routing rule.",
    results,
    cost: { wallMs: performance.now() - started, suiteCaptures: { calls: suiteSamples.length, elapsedMs: suiteCaptureMs },
      cliCommands: commands, externalModelCalls: 0 },
    limitations: [
      "Coding uses TA-authored synthetic source fixtures to measure dependency projection without executing the programs.",
      "Coding adds distinct Node-prefixed correction and qualification inputs. Its original two holdouts serve as historical regression cases. Workflow also requires an independently labeled shadow pair for each promotion.",
      "The workflow tickets are a synthetic transaction-support proxy. There were no live tickets, users, queue writes, or measured production outcomes.",
      "The samples are small and deliberately chosen. Final holdouts are excluded from correction and promotion. Baseline authoring time and human feedback time are unmeasured.",
    ],
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(await realpath(process.argv[1])).href) {
  const scratch = await mkdtemp(join(tmpdir(), "ta-production-pilot-"));
  try {
    const ta = (args) => spawnSync(process.execPath, [join(project, "src", "cli.ts"), ...args],
      { cwd: scratch, encoding: "utf8", timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
    console.log(JSON.stringify(await verifyProductionPilot(scratch, ta), null, 2));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
