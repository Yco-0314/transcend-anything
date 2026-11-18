import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("the rule-fit CLI distinguishes exact input numbers from silently rounded numbers", async t => {
  const root = await mkdtemp(join(tmpdir(), "ta-rule-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = async (name: string, value: string) => {
    const path = join(root, name);
    await writeFile(path, value);
    return path;
  };
  const config = { schemaVersion: 1, baseline: "fixed", alternative: "other", features: ["length"], costUnit: "calls", maxRegressions: 0 };
  const row = { id: "case", cohortSha256: createHash("sha256").update("case").digest("hex"), features: { length: 1 },
    baseline: { passed: false, cost: 1 }, alternative: { passed: true, cost: 1 } };
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const spec = await file("spec.json", JSON.stringify({ ...config, minSupport: 1 }));
  for (const [literal, exit] of [["100.00e-2",0],["1.00000000000000001",2],["1e-600",2]] as const) {
    const history = await file("history.jsonl", JSON.stringify(row).replace('"length":1','"length":'+literal));
    const result = spawnSync(process.execPath,[cli,"--workspace",root,"rule-fit",spec,history], { encoding:"utf8", timeout:12_000 });
    assert.equal(result.status,exit,result.stderr);
    if (exit === 0) assert.equal(JSON.parse(result.stdout).report.rule.cutoff,1);
    else assert.match(result.stderr,/integer/i);
  }
});
