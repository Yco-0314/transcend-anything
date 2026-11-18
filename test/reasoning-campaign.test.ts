import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
