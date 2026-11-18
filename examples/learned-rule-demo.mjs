import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const sha = value => createHash("sha256").update(value).digest("hex");
const spec = { schemaVersion: 1, baseline: "merge", alternative: "binary", costUnit: "key-comparisons",
  features: ["lengthRatio"], minSupport: 3, maxRegressions: 0 };

function workload(seed, name, count) {
  let state = seed;
  function draw(bound) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 4294967296 * bound);
  }
  return Array.from({ length: count }, (_, index) => {
    const n = 8 + draw(40);
    const longLength = n * [1, 2, 3, 4, 6, 8, 12, 16, 24, 32][draw(10)] + draw(n);
    let key = 0;
    const long = Array.from({ length: longLength }, () => (key += 1 + draw(5)));
    const keys = new Set();
    while (keys.size < n) keys.add(draw(key + 1));
    const short = [...keys].sort((a, b) => a - b);
    return { short, long, input: { id: name + "-" + index, cohortSha256: sha(JSON.stringify([short, long])),
      features: { lengthRatio: Math.floor(long.length / short.length) } } };
  });
}

// Both programs receive sorted arrays of unique integers. Count one three-way key comparison per call.
function intersect(method, short, long) {
  let cost = 0;
  const compare = (a, b) => { cost++; return a - b; };
  const output = [];
  if (method === "merge") {
    let i = 0, j = 0;
    while (i < short.length && j < long.length) {
      const order = compare(short[i], long[j]);
      if (order === 0) output.push(short[i]);
      if (order <= 0) i++;
      if (order >= 0) j++;
    }
  } else {
    for (const key of short) {
      let lo = 0, hi = long.length;
      while (lo < hi) {
        const mid = lo + Math.floor((hi - lo) / 2);
        const order = compare(key, long[mid]);
        if (order === 0) { output.push(key); break; }
        if (order < 0) hi = mid;
        else lo = mid + 1;
      }
    }
  }
  return { output, cost };
}

function measure(row) {
  const membership = new Set(row.long);
  const expected = row.short.filter(k => membership.has(k));
  function assess(method) {
    const { output, cost } = intersect(method, row.short, row.long);
    assert.deepEqual(output, expected);
    return { passed: true, cost };
  }
  return { id: row.input.id, baseline: assess("merge"), alternative: assess("binary") };
}

export async function runLearnedRuleDemo(cli, workspace) {
  const call = (...args) => JSON.parse(execFileSync(process.execPath,
    [cli, "--workspace", workspace, ...args], { encoding: "utf8", timeout: 30_000 }));
  async function save(name, contents) {
    const path = join(workspace, name);
    await writeFile(path, contents, { flag: "wx" });
    return [path, sha(contents)];
  }
  const lines = rows => rows.map(row => JSON.stringify(row) + "\n").join("");
  const [specPath] = await save("spec.json", JSON.stringify(spec));
  const seed = workload(13579, "seed", 24);
  const seedHistory = seed.map(row => ({ ...row.input, ...measure(row) }));
  const [seedPath] = await save("seed.jsonl", lines(seedHistory));
  const frozen = call("rule-fit", specPath, seedPath);
  async function forecast(fit, casesPath) {
    const packet = call("rule-predict", fit.runDirectory, fit.fitSha256, casesPath);
    const raw = await readFile(join(packet.runDirectory, "predictions.json"));
    assert.equal(sha(raw), packet.predictionsSha256);
    return { packet, selections: JSON.parse(raw).rows };
  }
  const development = workload(24680, "feedback", 16);
  const [developmentPath] = await save("development.jsonl", lines(development.map(row => row.input)));
  const { packet } = await forecast(frozen, developmentPath);
  const reviews = development.map(measure);
  const labelFile = await save("reviews.jsonl", lines(reviews));
  const inherited = call("rule-update", frozen.runDirectory, frozen.fitSha256, packet.runDirectory, packet.predictionsSha256, ...labelFile);
  const [resetPath] = await save("latest.jsonl", lines(development.map((row, i) => ({ ...row.input, ...reviews[i] }))));
  const reset = call("rule-fit", specPath, resetPath);
  const future = workload(98765, "future", 80);
  const [futurePath] = await save("future.jsonl", lines(future.map(row => row.input)));
  const selections = {};
  for (const [arm, fit] of Object.entries({ inherited, reset, frozen })) {
    selections[arm] = (await forecast(fit, futurePath)).selections;
  }
  const costs = { inherited: 0, reset: 0, frozen: 0, merge: 0, binary: 0, lengthEstimate: 0 };
  for (const [i, row] of future.entries()) {
    const { baseline, alternative } = measure(row);
    const byMethod = { merge: baseline.cost, binary: alternative.cost };
    for (const [arm, records] of Object.entries(selections)) {
      assert.equal(records[i].id, row.input.id);
      assert.equal(records[i].cohortSha256, row.input.cohortSha256);
      assert.ok(Object.hasOwn(byMethod, records[i].selected));
      costs[arm] += byMethod[records[i].selected];
    }
    costs.merge += baseline.cost;
    costs.binary += alternative.cost;
    const estimate = row.short.length * Math.ceil(Math.log2(row.long.length + 1));
    costs.lengthEstimate += estimate < row.short.length + row.long.length ? alternative.cost : baseline.cost;
  }
  const probeCost = rows => rows.reduce((n, r) => n + r.baseline.cost + r.alternative.cost, 0);
  const seedCost = probeCost(seedHistory), updateCost = probeCost(reviews);
  const setup = { inherited: seedCost + updateCost, reset: updateCost, frozen: seedCost, merge: 0, binary: 0, lengthEstimate: 0 };
  return { workspace, futureTasks: future.length, verifiedProgramOutputs: 2 * (seed.length + development.length + future.length),
    rule: inherited.report.rule, frozenRule: frozen.report.rule, resetRule: reset.report.rule, changeFromSeed: inherited.change,
    servingComparisons: costs, pairedTrainingComparisons: setup, heldOutAuditComparisons: costs.merge + costs.binary,
    totalComparisons: Object.fromEntries(Object.entries(costs).map(([arm, value]) => [arm, value + setup[arm]])) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const packed = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const cli = process.argv[2] ? resolve(process.argv[2]) : existsSync(packed) ? packed : fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const workspace = await mkdtemp(join(tmpdir(), "ta-learned-rule-"));
  console.log(JSON.stringify(await runLearnedRuleDemo(cli, workspace), null, 2));
}
