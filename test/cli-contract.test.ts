import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const call = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", timeout: 30_000 });

function receipt(result: ReturnType<typeof call>, status: number) {
  assert.equal(result.status, status, result.stderr || result.error?.message || result.stdout);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

test("help discovers commands and scoped usages without opening a workspace", () => {
  const global = call("--workspace", join(tmpdir(), "ta-workspace-does-not-exist"), "--help");
  assert.equal(global.status, 0, global.stderr);
  assert.equal(global.stderr, "");
  assert.match(global.stdout, /^Usage: ta /m);
  for (const command of ["--version", "artifact-capture", "improvement-run", "improvement-backup-restore", "improvement-group-promote"]) {
    assert.ok(global.stdout.includes(command), command);
  }
  assert.equal(call("help").stdout, global.stdout);
  const scoped = call("improvement-run", "--help");
  assert.equal(scoped.status, 0, scoped.stderr);
  assert.equal(scoped.stderr, "");
  assert.match(scoped.stdout, /improvement-run \[--strict\] <object> <input\.json> \[trial-id\]/u);
  assert.doesNotMatch(scoped.stdout, /artifact-capture/u);
  assert.equal(call("help", "improvement-run").stdout, scoped.stdout);
  const unknown = call("help", "improvement-unknown");
  assert.equal(unknown.status, 2);
  assert.equal(unknown.stdout, "");
  assert.match(unknown.stderr, /Unknown command/u);
  const bad = call("--help", "unexpected");
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, "");
});

test("version reads the package manifest and uses a single stdout line", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const version = call("--version");
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stderr, "");
  assert.equal(version.stdout, `${manifest.version}\n`);
  const bad = call("--version", "unexpected");
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, "");
});

test("strict runs set a decision exit code and retain receipts for failed arms", (t) => {
  const workspace = mkdtempSync(join(tmpdir(), "ta-cli-contract-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet", workspace]);
  const run = (...args: string[]) => call("--workspace", workspace, ...args);
  const snapshot = (name: string, value: unknown) => {
    const path = join(workspace, name);
    writeFileSync(path, JSON.stringify(value));
    return path;
  };
  const spec = snapshot("spec.json", { domain: "coding", artifact: {
    entrypoint: "run", source: 'export function run(input) { if (input === "fail") throw new Error("baseline failure"); return "reference"; }',
  }, cases: [
    { id: "anchor", input: "anchor", expected: "reference", protected: true },
    { id: "gate", input: "gate", expected: "corrected" },
  ] });
  const initialized = receipt(run("improvement-init", "contract", spec), 0);
  const valid = snapshot("input.json", "anchor");
  const failure = snapshot("failure.json", "fail");
  const ordinary = receipt(run("improvement-run", "contract", failure), 0);
  const strict = receipt(run("improvement-run", "--strict", "contract", failure), 1);
  for (const result of [ordinary, strict]) {
    assert.equal(result.objectId, "contract");
    assert.equal(result.releaseId, initialized.release.id);
    assert.equal(result.trialId, null);
    assert.equal(result.baseline.status, "failed");
    assert.equal(typeof result.baseline.error, "string");
    assert.ok(!Object.hasOwn(result.baseline, "output"));
    assert.ok(!Object.hasOwn(result, "candidate"));
  }
  const replay = receipt(run("improvement-replay", "contract", strict.id), 0);
  assert.equal(replay.reproduced, true);
  assert.equal(replay.receipt.baseline.status, "failed");
  const successful = receipt(run("improvement-run", "--strict", "contract", valid), 0);
  assert.equal(successful.baseline.status, "returned");
  assert.equal(successful.baseline.output, "reference");
  assert.ok(!Object.hasOwn(successful.baseline, "error"));

  const trial = receipt(run("improvement-trial", "contract", snapshot("trial.json", {
    parent: initialized.release.id, developmentRuns: [], artifact: { entrypoint: "run",
      source: 'export function run(input) { if (input === "shadow") throw new Error("candidate failure"); return input === "gate" ? "corrected" : "reference"; }' },
  })), 0);
  assert.equal(trial.status, "ready");
  const passedPair = receipt(run("improvement-run", "--strict", "contract", valid, trial.id), 0);
  assert.equal(passedPair.candidate.status, "returned");
  const shadow = snapshot("shadow.json", "shadow");
  const rejectedPair = receipt(run("improvement-run", "--strict", "contract", shadow, trial.id), 1);
  assert.equal(rejectedPair.trialId, trial.id);
  assert.equal(rejectedPair.baseline.status, "returned");
  assert.equal(rejectedPair.candidate.status, "failed");
  assert.equal(receipt(run("improvement-replay", "contract", rejectedPair.id), 0).reproduced, true);

  const bad = run("improvement-run", "--strict", "contract", join(workspace, "missing.json"));
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, "");
  assert.match(bad.stderr, /missing\.json/u);
});
