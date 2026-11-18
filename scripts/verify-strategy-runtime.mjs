import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";

export async function verifyStrategyRuntime(scratch, ta) {
  const workspace = join(scratch, "strategy workspace");
  const bin = join(scratch, "strategy test tools");
  const capture = join(scratch, "captured codex prompt");
  await Promise.all([mkdir(workspace), mkdir(bin)]);
  const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: workspace, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000,
  });
  git("init", "--quiet");

  await writeFile(join(bin, "codex"), `#!/usr/bin/env node
const fs = require('node:fs');
const prompt = fs.readFileSync(0, 'utf8');
fs.writeFileSync(process.env.TA_STRATEGY_VERIFY_CAPTURE, prompt);
fs.writeFileSync(process.argv[process.argv.indexOf('-o') + 1], '{"namedReexports":true}');
`, { mode: 0o700 });
  const environment = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    TA_STRATEGY_VERIFY_CAPTURE: capture };

  function command(args, expected = 0) {
    const result = ta(["--workspace", workspace, ...args], { env: environment });
    assert.equal(result.status, expected, `${args.join(" ")}: ${result.error?.message ?? (result.stderr || result.stdout)}`);
    if (expected !== 0) return result;
    assert.equal(result.stderr, "");
    return JSON.parse(result.stdout);
  }

  async function checkLive(active) {
    const iteration = command(["iterate", "--codex"]);
    assert.equal(iteration.status, "eligible");
    assert.equal(iteration.proposal.strategy.releaseId, active.releaseId);
    assert.equal(iteration.proposal.strategy.sha256, active.strategy.sha256);
    assert.equal(iteration.proposal.strategy.order, active.strategy.order);
    const request = await readFile(join(iteration.runDirectory, "proposal-input.json"));
    const archive = JSON.parse(request.toString("utf8"));
    const prompt = await readFile(capture, "utf8");
    assert.equal(archive.prompt, prompt);
    assert.equal(iteration.proposal.inputSha256, createHash("sha256").update(request).digest("hex"));
    assert.equal(iteration.proposal.promptSha256, createHash("sha256").update(prompt).digest("hex"));
    return { releaseId: active.releaseId, strategySha256: active.strategy.sha256,
      order: active.strategy.order, promptSha256: iteration.proposal.promptSha256, evidence: iteration.proposal.evidence };
  }

  const seed = command(["strategy-init"]);
  const first = command(["strategy-next"]);
  assert.equal(first.status, "ready");
  const child = command(["strategy-promote", first.runDirectory]);
  assert.equal(child.parentReleaseId, seed.releaseId);
  assert.deepEqual(command(["strategy-status"]), child);
  const coldChild = await checkLive(child);

  const second = command(["strategy-next", first.runDirectory]);
  assert.equal(second.status, "ready");
  const grandchild = command(["strategy-promote", second.runDirectory]);
  assert.equal(grandchild.parentReleaseId, child.releaseId);
  assert.notEqual(grandchild.strategy.sha256, child.strategy.sha256);
  assert.deepEqual(command(["strategy-status"]), grandchild);
  const coldGrandchild = await checkLive(grandchild);

  const validation = command(["strategy-validation"]);
  assert.equal(validation.active.releaseId, grandchild.releaseId);
  assert.equal(validation.parent.releaseId, child.releaseId);
  assert.equal(validation.failureChecks.invalid.status, "invalid");
  assert.equal(validation.failureChecks.timeout.status, "timeout");
  assert.equal(validation.strongComparison.identicalPolicy, true);
  assert.equal(validation.efficacy, "not-established");
  assert.equal(command(["strategy-status"]).releaseId, grandchild.releaseId);
  command(["strategy-promote", first.runDirectory], 2);
  assert.equal(command(["strategy-status"]).releaseId, grandchild.releaseId);

  const lock = join(workspace, ".git", "refs", "ta", "strategy.lock");
  await mkdir(dirname(lock), { recursive: true });
  await writeFile(lock, "", { flag: "wx" });
  try {
    command(["strategy-rollback"], 2);
    assert.equal(command(["strategy-status"]).releaseId, grandchild.releaseId);
  } finally {
    await rm(lock);
  }

  git("gc", "--prune=now");
  const rolledBack = command(["strategy-rollback"]);
  assert.equal(rolledBack.releaseId, child.releaseId);
  const rolledBackLive = await checkLive(child);
  assert.equal(rolledBackLive.promptSha256, coldChild.promptSha256);
  const rolledBackValidation = command(["strategy-validation"]);
  assert.equal(rolledBackValidation.active.releaseId, child.releaseId);

  const damaged = join(scratch, "damaged strategy qualification");
  await cp(second.runDirectory, damaged, { recursive: true });
  await writeFile(join(damaged, "decision.json"), "{\n");
  command(["strategy-promote", damaged], 2);
  assert.equal(command(["strategy-status"]).releaseId, child.releaseId);

  const restored = command(["strategy-restore", grandchild.releaseId]);
  assert.equal(restored.releaseId, grandchild.releaseId);
  const restoredLive = await checkLive(grandchild);
  assert.equal(restoredLive.promptSha256, coldGrandchild.promptSha256);
  const restoredValidation = command(["strategy-validation"]);
  assert.equal(restoredValidation.active.releaseId, grandchild.releaseId);
  const inputs = ({ tasks }) => tasks.map(({ id, fixtureSha256, feedbackSha256 }) => [id, fixtureSha256, feedbackSha256]);
  const accepted = ({ tasks }) => tasks.reduce((sum, { totals }) => sum + totals.active, 0);
  assert.equal(rolledBackValidation.corpusSha256, validation.corpusSha256);
  assert.equal(restoredValidation.corpusSha256, validation.corpusSha256);
  assert.deepEqual(inputs(rolledBackValidation), inputs(validation));
  assert.deepEqual(inputs(restoredValidation), inputs(validation));
  assert.deepEqual(rolledBackValidation.budget, validation.budget);
  assert.deepEqual(restoredValidation.budget, validation.budget);
  assert.ok(accepted(validation) > accepted(rolledBackValidation));
  assert.equal(accepted(restoredValidation), accepted(validation));
  return { proposer: "local deterministic fixture", seed, child, grandchild, coldChild, coldGrandchild,
    rolledBackLive, restoredLive, stalePromotionRejected: true, damagedQualificationRejected: true,
    interruptedUpdatePreservedActive: true, gitGcSurvived: true,
    activeAccepted: [validation, rolledBackValidation, restoredValidation].map(accepted),
    validation, rolledBackValidation, restoredValidation };
}
