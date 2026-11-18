import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runEngineTrial } from "../src/engine-trial.ts";

test("engine trial rejects a missing fact even when the configured projector hides it", async () => {
  const project = await mkdtemp(join(tmpdir(), "ta-engine-trial-test-"));
  try {
    const fixtures = join(project, "fixtures");
    const sourceCase = "development/named-reexport";
    const syntaxCase = "engine/syntax-error";
    const policy = join(project, "policy.json");
    const runs = join(project, "runs");
    await mkdir(fixtures, { recursive: true });
    await cp(new URL(`../fixtures/${sourceCase}`, import.meta.url), join(fixtures, sourceCase), { recursive: true });
    await cp(new URL(`../fixtures/${syntaxCase}`, import.meta.url), join(fixtures, syntaxCase), { recursive: true });
    const cases = JSON.parse(await readFile(new URL("../fixtures/cases.json", import.meta.url), "utf8"));
    await writeFile(join(fixtures, "cases.json"), JSON.stringify(cases.filter((value) => value.directory === sourceCase)));
    await writeFile(join(fixtures, "code-cases.json"), "[]\n");
    await writeFile(join(fixtures, "engine-cases.json"), "[]\n");
    await writeFile(policy, '{"namedReexports":false}\n');
    const workerPath = join(project, "worker.mjs");
    await writeFile(workerPath, `#!/usr/bin/env node\nif (process.argv[2].endsWith('/syntax-error')) { console.error('parse error in entry.js'); process.exit(1); }\nconsole.log(JSON.stringify({provider:'test-worker',sourceEvidenceId:'ev_${"f".repeat(64)}',links:[]}));\n`, { mode: 0o755 });

    const report = await runEngineTrial(project, workerPath, { fixtures, policy, runs, repetitions: 1 });
    assert.equal(report.status, "mismatch");
    assert.equal(report.evaluation.baseline[0].status, "passing");
    assert.match(report.evaluation.candidate[0].errors.join("\n"), /named-reexport/);
    assert.equal(report.projectedMatch, true);
    assert.equal(report.failureChecks[0].matched, true);
    assert.equal(JSON.parse(await readFile(join(report.runDirectory, "report.json"), "utf8")).status, "mismatch");
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});
