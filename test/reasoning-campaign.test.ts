import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const cli = process.env.TA_TEST_CLI ?? fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const sample = JSON.parse(await readFile(new URL("../fixtures/reasoning/campaign.json", import.meta.url), "utf8"));
const testPacket = () => structuredClone(sample);

async function workspace(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ta-reasoning-campaign-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "protocol.json");
  const command = (...args: string[]) => spawnSync(process.execPath, [cli, "--workspace", root, ...args],
    { encoding: "utf8", timeout: 20_000, maxBuffer: 8 * 1024 * 1024 });
  return { root, path, command };
}

test("reasoning campaign tracks equal budgets, holds learning until the next round, and replays a moved archive", async (t) => {
  const { root, path, command } = await workspace(t);
  const packet = testPacket();
  await writeFile(path, JSON.stringify(packet));
  const result = command("reasoning-campaign", path);
  assert.ok(result.status === 0 || result.status === 1, result.stderr);
  const { runDirectory, report } = JSON.parse(result.stdout);
  const saved = await readFile(join(runDirectory, "report.json"));
  assert.equal(createHash("sha256").update(saved).digest("hex"), "010766c2a8d1ebcdca735ed0bf99443ea4f5209cf76ba0374b1cf8deb20b52dd");
  assert.equal(report.rounds.length, 3);
  for (const [index, round] of report.rounds.entries()) {
    assert.equal(round.families.length, 2);
    for (const { arms } of round.families) {
      assert.equal(arms.fixed.development.length, 1);
      assert.ok(arms.inherited.development.length <= packet.policyAttempts);
      assert.ok(arms.reset.development.length <= packet.policyAttempts);
      assert.deepEqual(arms.reset.prior.map(({ attempts }) => attempts), [0, 0, 0]);
      if (index === 0) assert.deepEqual(arms.reset, arms.inherited);
      else assert.ok(arms.inherited.prior.some(({ attempts }) => attempts > 0));
      for (const arm of Object.values(arms) as { holdout: { verified: boolean; work: number }[] }[]) {
        assert.equal(arm.holdout.length, 1);
        assert.equal(arm.holdout[0].verified, true);
        assert.ok(arm.holdout[0].work <= packet.workBudget);
      }
    }
  }
  const moved = join(root, "moved");
  await rename(runDirectory, moved);
  await rm(path);
  const replay = command("reasoning-campaign-replay", moved);
  assert.equal(replay.status, result.status, replay.stderr);
  assert.deepEqual(JSON.parse(replay.stdout), { runDirectory: moved, report });
  const reportPath = join(moved, "report.json");
  await writeFile(reportPath, (await readFile(reportPath, "utf8")).replace('"round-1"', '"changed"'));
  const rejected = command("reasoning-campaign-replay", moved);
  assert.equal(rejected.status, 2);
  assert.match(rejected.stderr, /reasoning.*report/i);
});

test("reasoning campaign rejects a renamed and reordered repeat across phases", async (t) => {
  const { path, command } = await workspace(t);
  const packet = testPacket();
  const source = packet.rounds[0].development[1].input.edges!;
  packet.rounds[2].holdout[1].input.edges = [...source].reverse();
  await writeFile(path, JSON.stringify(packet));
  const reply = command("reasoning-campaign", path);
  assert.equal(reply.status, 2);
  assert.match(reply.stderr, /reused.*problem/i);
});

test("changing a holdout answer cannot alter subsequent development policy selection", async (t) => {
  const { path, command } = await workspace(t);
  const run = async (packet: unknown) => {
    await writeFile(path, JSON.stringify(packet));
    const reply = command("reasoning-campaign", path);
    assert.ok(reply.status === 0 || reply.status === 1, reply.stderr);
    return JSON.parse(reply.stdout).report;
  };
  const packet = testPacket();
  const before = await run(packet);
  packet.rounds[0].holdout[0].input.clauses = [[]];
  const after = await run(packet);
  const development = ({ rounds }) => rounds.map(({ families }) => families.map(({ arms }) =>
    Object.values(arms).map(({ prior, development, selected }) => ({ prior, development, selected }))));
  assert.notDeepEqual(before.rounds[0].families[0].arms.inherited.holdout, after.rounds[0].families[0].arms.inherited.holdout);
  assert.deepEqual(development(before), development(after));
});

test("a spent work budget cannot be reported as a successful evaluation", async (t) => {
  const { path, command } = await workspace(t);
  const packet = { ...testPacket(), workBudget: 1 };
  await writeFile(path, JSON.stringify(packet));
  const reply = command("reasoning-campaign", path);
  assert.equal(reply.status, 1, reply.stderr);
  const { report } = JSON.parse(reply.stdout);
  assert.equal(report.summary.outcome, "not-demonstrated");
  for (const { families } of report.rounds) {
    for (const { arms } of families) {
      assert.equal(arms.inherited.selected, null);
      assert.equal(arms.inherited.holdout.length, 0);
      assert.ok(arms.inherited.development.every(({ accepted }) => !accepted));
    }
  }
});

test("version two records structural cohorts and a declared payoff horizon in the replay", async (t) => {
  const { path, command } = await workspace(t);
  const packet = { ...testPacket(), schemaVersion: 2, adoptionHorizon: 16 };
  await writeFile(path, JSON.stringify(packet));
  const reply = command("reasoning-campaign", path);
  assert.ok(reply.status === 0 || reply.status === 1, reply.stderr);
  const { report, runDirectory } = JSON.parse(reply.stdout);
  const saved = await readFile(join(runDirectory, "report.json"));
  assert.equal(createHash("sha256").update(saved).digest("hex"), "65c6cd765b67999c69db53bd63dbd46d115e17fd552de2a22f44edb6ee9ddd10");
  assert.equal(report.schemaVersion, 2);
  assert.equal(report.method, "payoff-reasoning-policy@2");
  assert.equal(report.adoptionHorizon, 16);
  const [sat, pathSearch] = report.rounds[0].families;
  assert.deepEqual([sat.arms.fixed.decisions[0].cohort, sat.arms.fixed.decisions[0].selected], ["horn", "structural-dpll"]);
  assert.deepEqual([pathSearch.arms.fixed.decisions[0].cohort, pathSearch.arms.fixed.decisions[0].selected],
    ["general", "structural-shortest-path"]);
  assert.ok(report.summary.families.every(({ equalCoverage }) => equalCoverage));
  await rm(path);
  const replay = command("reasoning-campaign-replay", runDirectory);
  assert.equal(replay.status, reply.status, replay.stderr);
  assert.deepEqual(JSON.parse(replay.stdout).report, report);
});

test("the frozen control pays for the same warmup and keeps its initial search history across later rounds", async (t) => {
  const { path, command } = await workspace(t);
  const packet = { ...testPacket(), schemaVersion: 3, adoptionHorizon: 16 };
  async function run() {
    await writeFile(path, JSON.stringify(packet));
    const reply = command("reasoning-campaign", path);
    assert.ok(reply.status === 0 || reply.status === 1, reply.stderr);
    return JSON.parse(reply.stdout);
  }
  const { report, runDirectory } = await run();
  assert.equal(report.schemaVersion, 3);
  for (const { family, arms: totals } of report.summary.families) {
    const [warmup, second, third] = report.rounds.map((round) => round.families.find((row) => row.family === family).arms);
    assert.deepEqual(warmup.frozen, warmup.inherited);
    assert.deepEqual(second.frozen, second.inherited);
    const frozenHistory = second.frozen.decisions[0].prior;
    assert.ok(frozenHistory.some((p) => p.probes > 0));
    assert.deepEqual(third.frozen.decisions[0].prior, frozenHistory);
    assert.notDeepEqual(third.inherited.decisions[0].prior, frozenHistory);
    const charged = [warmup, second, third].flatMap((arms) => arms.frozen.development).reduce((sum, row) => sum + row.work, 0);
    assert.ok(warmup.frozen.development[0].work > 0);
    assert.equal(totals.frozen.developmentWork, charged);
  }
  packet.rounds[0].holdout[0].input.clauses = [[]];
  const changed = (await run()).report;
  assert.notDeepEqual(changed.rounds[0].families[0].arms.frozen.holdout, report.rounds[0].families[0].arms.frozen.holdout);
  assert.deepEqual(changed.rounds.slice(1), report.rounds.slice(1));
  await rm(path);
  const replay = command("reasoning-campaign-replay", runDirectory);
  assert.equal(replay.status, 1, replay.stderr);
  assert.deepEqual(JSON.parse(replay.stdout).report, report);
});

test("an initial lesson can beat fixed and reset controls without demonstrating any gain from later updates", async (t) => {
  const { path, command } = await workspace(t);
  function cases(id: number) {
    // Repeated problem shapes make the same first-round lesson useful throughout the campaign.
    const clauses = [[], [id % 12 + 1], [-(Math.floor(id / 12) + 1)]];
    const edges = Array.from({ length: 11 }, (_, i) => [0, i + 1, 1]);
    edges.push([11, 0, id + 2]);
    return [
      { id: "sat-" + id, family: "cnf-sat", input: { variables: 12, clauses } },
      { id: "path-" + id, family: "weighted-path", input: { vertices: 12, source: 0, target: 11, edges } },
    ];
  }
  const rounds = Array.from({ length: 4 }, (_, index) => ({
    id: "r" + index,
    development: cases(index * 11),
    holdout: Array.from({ length: 10 }, (_, i) => cases(index * 11 + i + 1)).flat(),
  }));
  async function run(schemaVersion: number, expectedExit: number) {
    await writeFile(path, JSON.stringify({ schemaVersion, policyAttempts: 3, workBudget: 20_000, adoptionHorizon: 200, rounds }));
    const reply = command("reasoning-campaign", path);
    assert.equal(reply.status, expectedExit, reply.stderr);
    return JSON.parse(reply.stdout).report;
  }
  const original = await run(2, 0);
  assert.equal(original.summary.outcome, "improved");
  const comparison = await run(3, 1);
  assert.equal(comparison.summary.outcome, "not-demonstrated");
  for (const [i, { arms, expected, equalCoverage }] of comparison.summary.families.entries()) {
    assert.equal(expected, 40);
    assert.equal(equalCoverage, true);
    assert.deepEqual(arms.frozen, arms.inherited);
    for (const arm of ["fixed", "reset", "inherited"]) {
      assert.deepEqual(arms[arm], original.summary.families[i].arms[arm]);
    }
  }
  // Only the warmup graph is now uniformly weighted. Learning about general graphs starts in round two.
  const warmupEdges = rounds[0].development[1].input.edges!;
  warmupEdges[warmupEdges.length - 1][2] = 1;
  const laterLearning = await run(3, 0);
  assert.equal(laterLearning.summary.outcome, "improved");
  const paths = laterLearning.summary.families.find(({ family }) => family === "weighted-path");
  assert.ok(paths.arms.inherited.totalWork < paths.arms.frozen.totalWork);
});
