import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { cpus, loadavg, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const recordsPerLane = 2048;
const independentWaves = 24;
const freshConflictWaves = 6;
const sharedRequestWaves = 6;
const triplet = ["lane-a", "lane-b", "lane-c"];
const budget = { freshRunP95Ms: 2000, nodeMaxRssKiB: 512 * 1024 };
const dist = resolve(process.argv[2]);
const modules = pathToFileURL(dist + "/");
const { evaluatorIdentity, initializeImprovement, readImprovementLedger, runImprovement } = await import(new URL("improvement.js", modules));
const { inputIdentity } = await import(new URL("improvement-identity.js", modules));
const { writeImprovementStore } = await import(new URL("improvement-store.js", modules));

function quantile(values, p) {
  const sorted = values.toSorted((left, right) => left - right);
  return sorted[Math.ceil(sorted.length * p) - 1];
}

async function worker() {
  const workspace = process.argv[4];
  await evaluatorIdentity();
  process.on("message", async ({ lane, requestId, input }) => {
    const start = performance.now();
    let result;
    try {
      const receipt = await runImprovement(workspace, lane, input, undefined, undefined, requestId);
      assert.equal(receipt.baseline.status, "returned");
      assert.deepEqual(receipt.baseline.output, { queue: "routing" });
      result = { status: "returned", receiptId: receipt.id };
    } catch (error) {
      const message = String(error?.message ?? error);
      const gitError = String(error?.cause?.stderr ?? "");
      result = { status: /ledger changed/.test(message) ? "cas-conflict" : "error", message, gitError };
    }
    process.send({ ...result, lane, requestId, latencyMs: performance.now() - start, nodeMaxRssKiB: process.resourceUsage().maxRSS });
  });
  process.send("ready");
}

async function seed(workspace, lane) {
  await initializeImprovement(workspace, lane, { domain: "workflow", artifact: { defaultQueue: "routing", rules: [] },
    cases: [{ id: "check", input: { topic: "routing" }, expected: { queue: "routing" } }] });
  const seed = await runImprovement(workspace, lane, { topic: "sample" }, undefined, undefined, "seed");
  const { id, state } = await readImprovementLedger(workspace, lane);
  const { objectId: _object, earliestFeedbackAt: _time, ...receipt } = seed;
  state.runs = Array.from({ length: recordsPerLane }, (_, index) => {
    const input = { topic: "sample", lane, ticket: index, simulation: "x".repeat(1024) };
    return { ...receipt, id: String(index), requestId: "fixture-" + index, input, inputSha256: inputIdentity(input) };
  });
  const start = performance.now();
  await writeImprovementStore(workspace, lane, state, id);
  return performance.now() - start;
}

async function runBlock() {
  const workspace = await mkdtemp(join(tmpdir(), "ta-contention-scale-"));
  const workers = [];
  try {
    execFileSync("git", ["init", "-q", workspace]);
    const fixtureBuildMs = [];
    for (const lane of triplet) fixtureBuildMs.push(await seed(workspace, lane));
    for (const lane of triplet) {
      workers.push(fork(fileURLToPath(import.meta.url), [dist, "worker", workspace, lane], { stdio: ["ignore", "ignore", "inherit", "ipc"] }));
    }
    await Promise.all(workers.map(async (child) => assert.equal((await once(child, "message"))[0], "ready")));
    const waves = [];
    const before = { load: loadavg(), at: new Date().toISOString() };
    async function wave(kind, index, serial) {
      const sharedLane = kind !== "independent";
      const sharedKey = kind === "same-request";
      const results = await Promise.all(workers.slice(0, sharedLane ? 2 : workers.length).map(async (child, worker) => {
        const call = { lane: sharedLane ? "lane-a" : triplet[worker],
          requestId: kind + "-" + index + (sharedKey ? "" : "-" + worker),
          input: { topic: "evaluation", ticket: index, caller: sharedKey ? 0 : worker } };
        const response = once(child, "message");
        child.send(call);
        return { worker, ...(await response)[0] };
      }));
      waves.push({ kind, index, serial, results });
    }
    for (let index = 0; index < independentWaves; index++) {
      await wave("independent", index, index);
      if (index % 4 === 3) {
        const race = Math.floor(index / 4);
        await wave("distinct-request", race, index);
        await wave("same-request", race, index);
      }
    }
    const all = waves.flatMap(({ results }) => results);
    const bad = all.filter(({ status }) => status === "error");
    assert.equal(bad.length, 0, JSON.stringify(bad));
    const independent = waves.filter(({ kind }) => kind === "independent");
    assert.equal(independent.length, independentWaves);
    assert.equal(independent.flatMap(({ results }) => results).every(({ status }) => status === "returned"), true);
    const contention = waves.filter(({ kind }) => kind === "distinct-request");
    assert.equal(contention.length, freshConflictWaves);
    const retries = waves.filter(({ kind }) => kind === "same-request");
    assert.equal(retries.length, sharedRequestWaves);
    assert.equal(retries.every(({ results: [a, b] }) => a.status === "returned" && b.status === "returned" && a.receiptId === b.receiptId), true);
    for (const lane of triplet) {
      const ledger = await readImprovementLedger(workspace, lane);
      const observed = new Set(all.filter((entry) => entry.lane === lane && entry.status === "returned").map(({ receiptId }) => receiptId));
      const stored = new Set(ledger.state.runs.slice(recordsPerLane).map(({ id }) => id));
      assert.deepEqual(stored, observed);
    }
    const samples = independent.map(({ results }) => results[0].latencyMs);
    const freshRunP95Ms = quantile(samples, 0.95);
    const nodeMaxRssKiB = Math.max(process.resourceUsage().maxRSS, ...all.map((entry) => entry.nodeMaxRssKiB));
    return { passed: freshRunP95Ms <= budget.freshRunP95Ms && nodeMaxRssKiB <= budget.nodeMaxRssKiB,
      platform: process.platform, arch: process.arch, node: process.version, cpu: cpus().length,
      git: execFileSync("git", ["--version"], { encoding: "utf8" }).trim(),
      fixture: { recordsPerLane, lanes: triplet, fixtureBuildMs }, before, after: { load: loadavg(), at: new Date().toISOString() },
      budget, freshRunP50Ms: quantile(samples, 0.5), freshRunP95Ms, nodeMaxRssKiB,
      distinctRequestCasConflicts: contention.flatMap(({ results }) => results).filter(({ status }) => status === "cas-conflict").length,
      sameRequestRetryPairs: retries.length, waves };
  } finally {
    await Promise.all(workers.map(async (child) => {
      const exit = once(child, "exit");
      child.disconnect();
      await exit;
    }));
    await rm(workspace, { recursive: true, force: true });
  }
}

if (process.argv[3] === "worker") await worker();
else console.log(JSON.stringify(await runBlock(), null, 2));
