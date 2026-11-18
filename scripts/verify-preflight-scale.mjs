import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const modules = process.argv[2] ? pathToFileURL(resolve(process.argv[2]) + "/") : new URL("../src/", import.meta.url);
const ext = process.argv[2] ? ".js" : ".ts";
const { initializeImprovement, readImprovementLedger, runImprovement } = await import(new URL("improvement" + ext, modules));
const { writeImprovementStore } = await import(new URL("improvement-store" + ext, modules));
const { inputIdentity } = await import(new URL("improvement-identity" + ext, modules));

const workspace = await mkdtemp(join(tmpdir(), "ta-preflight-scale-"));
const fixtures = [128, 512, 2048];
const sampleCount = 12;
const limits = { freshRunP95Ms: 2000, nodeMaxRssKiB: 512 * 1024 };
try {
  execFileSync("git", ["init", "-q", workspace]);
  const results = [];
  for (const size of fixtures) {
    const objectId = "scale-" + size;
    await initializeImprovement(workspace, objectId, { domain: "workflow", artifact: { defaultQueue: "routing", rules: [] },
      cases: [{ id: "check", input: { topic: "routing" }, expected: { queue: "routing" } }] });
    const seed = await runImprovement(workspace, objectId, { topic: "sample", ticket: 0 }, undefined, undefined, "seed");
    const { id, state } = await readImprovementLedger(workspace, objectId);
    const { objectId: _object, earliestFeedbackAt: _time, ...receipt } = seed;
    state.runs = Array.from({ length: size }, (_, index) => {
      const input = { topic: "sample", ticket: index, simulation: "x".repeat(1024) };
      return { ...receipt, id: String(index), requestId: "fixture-" + index, input, inputSha256: inputIdentity(input) };
    });
    const load = performance.now();
    await writeImprovementStore(workspace, objectId, state, id);
    const fixtureBuildMs = performance.now() - load;
    const samples = [];
    for (let index = 0; index < sampleCount; index++) {
      const start = performance.now();
      const result = await runImprovement(workspace, objectId, { topic: "evaluation", ticket: index }, undefined, undefined, "sample-" + index);
      if (result.baseline.status !== "returned") throw new Error("Scale probe did not produce an outcome.");
      samples.push(performance.now() - start);
    }
    const final = await readImprovementLedger(workspace, objectId);
    if (final.state.runs.length !== size + sampleCount) throw new Error("Scale probe lost receipts.");
    samples.sort((left, right) => left - right);
    results.push({ ledgerRecords: size, sampleCount, fixtureBuildMs, freshRunP50Ms: samples[Math.ceil(sampleCount * 0.5) - 1],
      freshRunP95Ms: samples[Math.ceil(sampleCount * 0.95) - 1] });
  }
  const nodeMaxRssKiB = process.resourceUsage().maxRSS;
  const passed = nodeMaxRssKiB <= limits.nodeMaxRssKiB && results.every(({ freshRunP95Ms }) => freshRunP95Ms <= limits.freshRunP95Ms);
  console.log(JSON.stringify({ passed, platform: process.platform, arch: process.arch, node: process.version, limits, nodeMaxRssKiB, results }, null, 2));
  if (!passed) process.exitCode = 1;
} finally {
  await rm(workspace, { recursive: true, force: true });
}
