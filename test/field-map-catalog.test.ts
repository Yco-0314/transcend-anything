import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { startFieldMap, extendFieldMap } from "../src/field-map-archive.ts";
import { fitFieldMap } from "../src/field-map.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

test("checked field experience produces portable predictions with evidence for every model", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "ta-map-catalog-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const command = (...args: string[]) => JSON.parse(execFileSync(process.execPath,
    [cli, "--workspace", workspace, ...args], { encoding: "utf8", stdio: ["ignore","pipe","pipe"] }));
  const path = join(workspace, "input.json");
  const inputs = ["first", "second", "third"];
  async function source(target: string, evaluate: (s: string) => string, names = inputs, refute = false) {
    const spec = {schemaVersion:1, targetSha256:target.repeat(64), inputs:names, outputs:["flag", "base"], budget:4, observations:[]};
    const adapt = (input: string) => ({input,output:evaluate(input)});
    const measurements = fitFieldMap(spec).queries.map(adapt);
    await writeFile(path, JSON.stringify({...spec, observations:measurements}));
    const plan = await startFieldMap(workspace,path);
    const independent = Array.from({length:8}, (_,i)=>i.toString(2).padStart(3,"0"))
      .find(s => !measurements.some(row => row.input === s))!;
    await writeFile(path, JSON.stringify({schemaVersion:1,targetSha256:spec.targetSha256,
      observations:[{input:independent,output:refute ? "11" : evaluate(independent)}]}));
    const audit = await extendFieldMap(workspace, plan.runDirectory, plan.receiptSha256, path, true);
    return {directory:relative(workspace,audit.runDirectory), receiptSha256:audit.receiptSha256};
  }
  const file = async (dir: string, name: string) => JSON.parse(await readFile(join(dir,name),"utf8"));
  async function derive(audits: unknown[]) {
    await writeFile(path, JSON.stringify({schemaVersion:1,audits}));
    return command("field-map-catalog",path);
  }
  const left = (s: string) => s[0] + "0";
  const right = (s: string) => (s[2] === "0" ? "1" : "0") + "1";
  const a = await source("a",left), b = await source("b",right), c = await source("c",left);
  const build = await derive([c,b,a]);
  const { runDirectory, receiptSha256, report } = build;
  assert.equal(report.modelCount,2);
  const catalog = await file(runDirectory,"catalog.json"), models = await file(runDirectory,"models.json");
  assert.deepEqual(models.inputs,inputs);
  assert.deepEqual(models.models.map(m=>m.id),catalog.candidates);
  for (const probe of catalog.probes) assert.deepEqual(probe.outcomes,
    models.models.map(m => m.rules[0].input === "first" ? left(probe.id) : right(probe.id)));
  const policy = command("probe-policy",join(runDirectory,"catalog.json"));
  const checked = command("probe-policy-check","--from-run",policy.runDirectory,policy.receiptSha256);
  assert.ok(checked.receiptSha256);
  assert.equal((await derive([a,b,c])).receiptSha256,receiptSha256);
  const revised = command("field-map-catalog",path,"--synthesize-marker");
  assert.equal(revised.report.singleProbe.status,"found");
  assert.deepEqual(command("field-map-catalog-replay",revised.runDirectory,revised.receiptSha256).report,revised.report);
  assert.ok(!("singleProbe" in report));
  assert.equal((await derive([a])).report.modelCount,1);
  await assert.rejects(derive([a,a]),/duplicate/i);
  await assert.rejects(derive([a,await source("a",right)]),/conflict/i);
  await assert.rejects(derive([a,await source("d",left,[...inputs].reverse())]),/schema|fields/i);
  await assert.rejects(derive([await source("e",left,inputs,true)]),/confirmed/i);
  await assert.rejects(derive([{...a,receiptSha256:"0".repeat(64)}]),/digest/i);
  const moved = join(workspace,basename(runDirectory));
  await rename(runDirectory,moved);
  await rm(join(workspace,"runs"),{recursive:true});
  assert.deepEqual(command("field-map-catalog-replay",moved,receiptSha256).report,report);
  await writeFile(join(moved,"models.json"),"{}");
  assert.throws(()=>command("field-map-catalog-replay",moved,receiptSha256),/differs/i);
});
