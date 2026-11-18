import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const [tarball, expectedPackage, protocol, expectedProtocol, holdout, reportDirectory, staged, ...extra] = process.argv.slice(2);
if (!reportDirectory || extra.length || (staged !== undefined && staged !== "--staged")) {
  throw new Error("Use replay-bounded-pilots.mjs <tarball> <package-sha256> <routing-protocol> <protocol-sha256> <routing-holdout> <new-report-directory> [--staged].");
}
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const json = (value) => JSON.stringify(value, null, 2) + "\n";
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const exec = promisify(execFile);
const project = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(reportDirectory);
const scratch = await mkdtemp(join(tmpdir(), "ta-bounded-pilot-"));
const timing = { timeout: 180_000, maxBuffer: 8 * 1024 * 1024 };
const command = (script, ...args) => exec(process.execPath, [join(project, "scripts", script), ...args], timing);

try {
  const frozenPackage = join(scratch, "candidate.tgz");
  const frozenProtocol = join(scratch, "routing-protocol.json");
  const frozenHoldout = join(scratch, "routing-holdout.json");
  await copyFile(resolve(tarball), frozenPackage);
  await copyFile(resolve(protocol), frozenProtocol);
  await copyFile(resolve(holdout), frozenHoldout);
  assert.equal(sha256(await readFile(frozenPackage)), expectedPackage, "Candidate tarball digest differs.");
  const protocolBytes = await readFile(frozenProtocol);
  assert.equal(sha256(protocolBytes), expectedProtocol, "Frozen routing protocol digest differs.");
  const holdoutSha256 = sha256(await readFile(frozenHoldout));
  assert.equal(holdoutSha256, JSON.parse(protocolBytes).holdoutSha256, "Routing holdout digest differs.");

  const consumer = join(scratch, "consumer");
  await mkdir(consumer);
  await writeFile(join(consumer, "package.json"), '{"name":"ta-pilot-consumer","private":true}\n', { flag: "wx" });
  const install = ["install", "--no-audit", "--no-fund", "--offline", "--ignore-scripts", "--omit=optional", "--no-save", frozenPackage];
  const npmCli = process.env.npm_execpath;
  await exec(npmCli ? process.execPath : "npm", npmCli ? [npmCli, ...install] : install, { cwd: consumer, ...timing });
  const installed = join(consumer, "node_modules", "transcend-anything");
  const cli = join(installed, "dist", "cli.js");
  const { stdout: version } = await exec(process.execPath, [cli, "--version"], timing);
  assert.equal(version.trim(), (await readJson(join(installed, "package.json"))).version);

  const frozenCoding = join(scratch, "frozen-coding");
  const codingWorkspace = join(scratch, "coding");
  const routingWorkspace = join(scratch, "routing");
  const { stdout: prepared } = await command("verify-self-code-pilot.mjs", "prepare", frozenCoding);
  const codingManifestSha256 = JSON.parse(prepared).manifestSha256;
  const mode = staged ? [staged] : [];
  await command("verify-self-code-pilot.mjs", "run", frozenCoding, codingManifestSha256, codingWorkspace, installed, ...mode);
  await command("pilot-release-routing.mjs", "run", frozenProtocol, expectedProtocol, frozenHoldout, routingWorkspace, installed, ...mode);

  const coding = await readJson(join(codingWorkspace, "report.json"));
  const routing = await readJson(join(routingWorkspace, "report.json"));
  assert.equal(coding.runtime.installation, "installed-package");
  assert.equal(routing.runtime.installation, "installed-package");
  assert.equal(coding.staged, Boolean(staged));
  assert.equal(routing.staged, Boolean(staged));
  const strongRoutingPairs = { bothPass: 0, learnedOnly: 0, strongOnly: 0, neitherPass: 0 };
  const finalRound = `round-${routing.rounds.length}`;
  for (const { scores } of routing.results) {
    const learned = scores[finalRound].passed;
    const strong = scores.strong.passed;
    strongRoutingPairs[learned ? (strong ? "bothPass" : "learnedOnly") : (strong ? "strongOnly" : "neitherPass")]++;
  }
  const summary = {
    schemaVersion: 1,
    evidence: "installed historical regression replay", staged: Boolean(staged),
    evaluatedPackage: { version: version.trim(), sha256: expectedPackage },
    runtime: { node: process.version, platform: process.platform, architecture: process.arch },
    coding: { reference: coding.reference, manifestSha256: codingManifestSha256, controlSha256: coding.versions.strongFixed,
      holdout: coding.holdout.totals, paired: coding.holdout.paired, retainedGates: coding.retention.retainedGates ?? [],
      usedForShadow: coding.usedForShadow,
      rolloutRuns: coding.promotions.flatMap(({ shadow }) => shadow ? [shadow.runId] : []),
      replayed: coding.promotions.flatMap(({ replayedDevelopmentRun }) => replayedDevelopmentRun ? [replayedDevelopmentRun] : []) },
    workflow: { sourceReceiptsPackageSha256: routing.packageSha256, protocolSha256: expectedProtocol, holdoutSha256,
      controlSha256: routing.strongArtifactSha256, holdout: routing.totals, paired: strongRoutingPairs, replayed: routing.replayed },
    costs: { humanSeconds: null, modelCost: null, timingScope: "local arm execution; no end-to-end cost comparison" },
    externalWrites: routing.externalWrites,
    liveAcceptance: "pending independent prospective samples and blinded review",
  };
  await mkdir(output);
  for (const [name, value] of [["coding.json", coding], ["workflow.json", routing], ["summary.json", summary]]) {
    await writeFile(join(output, name), json(value), { flag: "wx", mode: 0o600 });
  }
  process.stdout.write(json(summary));
} finally {
  await rm(scratch, { recursive: true, force: true });
}
