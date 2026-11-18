import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const nodeVersion = "v24.22.1";
const npmVersion = "11.19.1";
const commitPattern = /^[a-f0-9]{40}$/u;
const packagePattern = /^transcend-anything-\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\.tgz$/u;
const platforms = ["darwin-arm64", "linux-arm64", "linux-x64"];
const buildReceipts = ["build-a.json", "build-b.json"];
const json = async (path) => JSON.parse(await readFile(path, "utf8"));
const writeJson = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
const command = (program, args, cwd = process.cwd(), env = process.env) =>
  execFileSync(program, args, { cwd, env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"] });
const npm = (args, cwd) => command("npm", args, cwd);
const hash = (algorithm, bytes) => createHash(algorithm).update(bytes).digest("hex");

function checkTools() {
  assert.equal(process.version, nodeVersion, "Unexpected Node version.");
  assert.equal(npm(["--version"]).trim(), npmVersion, "Unexpected npm version (use the npm bundled in the pinned Node distribution).");
}

async function identify(directory, name) {
  const bytes = await readFile(join(directory, name));
  return { name, bytes: bytes.length, sha256: hash("sha256", bytes) };
}

async function verifiedBuild(directory, commit) {
  assert.match(commit, commitPattern);
  const record = await json(join(directory, "build.json"));
  await verifyBuildRecord(directory, commit, record);
  return record;
}

async function verifyBuildRecord(directory, commit, record) {
  assert.equal(record.commit, commit);
  assert.match(record.tree, commitPattern);
  assert.deepEqual(record.toolchain, { node: nodeVersion, npm: npmVersion });
  assert.match(record.package.name, packagePattern);
  assert.equal(record.source.name, record.package.name.replace(/\.tgz$/u, "-source.tar.gz"));
  for (const artifact of [record.package, record.source]) {
    assert.deepEqual(await identify(directory, artifact.name), artifact, `Build digest differs for ${artifact.name}.`);
  }
}

function sourceTree(commit) {
  return command("git", ["rev-parse", "--verify", `${commit}^{tree}`]).trim();
}

async function writeChecksums(directory, names) {
  const entries = await Promise.all([...names].sort().map((name) => identify(directory, name)));
  await writeFile(join(directory, "SHA256SUMS"), entries.map(({ name, sha256 }) => `${sha256}  ${name}\n`).join(""), { flag: "wx" });
}

async function build(commit, directory, flag) {
  assert.match(commit, commitPattern, "Pass a full Git commit ID.");
  assert.ok(flag === undefined || flag === "--offline", "Unknown build option.");
  checkTools();
  const tree = sourceTree(commit);
  const manifest = JSON.parse(command("git", ["show", `${commit}:package.json`]));
  const packageName = `${manifest.name}-${manifest.version}.tgz`;
  assert.match(packageName, packagePattern);
  const sourceName = packageName.replace(/\.tgz$/u, "-source.tar.gz");
  const scratch = await mkdtemp(join(tmpdir(), "ta-clean-release-build-"));
  try {
    const archive = join(scratch, sourceName);
    const source = join(scratch, "source");
    await mkdir(source);
    command("git", ["-c", "tar.umask=0002", "archive", "--format=tar.gz", "--output", archive, commit]);
    command("tar", ["-xzf", archive, "-C", source]);
    const environment = { ...process.env, npm_config_registry: "https://registry.npmjs.org", TZ: "UTC", LC_ALL: "C" };
    command("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund", ...(flag ? [flag] : [])], source, environment);
    const packed = JSON.parse(command("npm", ["pack", "--json", "--pack-destination", scratch, ...(flag ? [flag] : [])], source, environment));
    assert.equal(packed.length, 1);
    assert.equal(packed[0].filename, packageName);
    await mkdir(directory, { recursive: true });
    await Promise.all([sourceName, packageName].map((name) => cp(join(scratch, name), join(directory, name), { errorOnExist: true, force: false })));
    const record = { commit, tree, toolchain: { node: nodeVersion, npm: npmVersion },
      package: await identify(directory, packageName), source: await identify(directory, sourceName) };
    const runIdentity = process.env.TA_RELEASE_BUILD_ID ?? basename(scratch);
    const receipt = { build: record, platform: process.platform, arch: process.arch, git: command("git", ["--version"]).trim(), runIdentity };
    await writeJson(join(directory, "build.json"), record);
    await writeJson(join(directory, "build-receipt.json"), receipt);
    console.log(JSON.stringify(record));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function compare(commit, firstDirectory, secondDirectory, directory) {
  const [first, second] = await Promise.all([verifiedBuild(firstDirectory, commit), verifiedBuild(secondDirectory, commit)]);
  assert.deepEqual(first, second, "Independent build identities differ.");
  assert.equal(first.tree, sourceTree(commit), "Build records refer to a different source tree.");
  const receipts = await Promise.all([firstDirectory, secondDirectory].map((path) => json(join(path, "build-receipt.json"))));
  verifyBuildReceipts(receipts, first);
  const names = [first.package.name, first.source.name];
  for (const name of names) {
    const [firstBytes, secondBytes] = await Promise.all([readFile(join(firstDirectory, name)), readFile(join(secondDirectory, name))]);
    assert.ok(firstBytes.equals(secondBytes), `Independent build bytes differ for ${name}.`);
  }
  await mkdir(directory, { recursive: true });
  await Promise.all(names.map((name) => cp(join(firstDirectory, name), join(directory, name), { errorOnExist: true, force: false })));
  await writeJson(join(directory, "build.json"), first);
  await Promise.all(buildReceipts.map((name, index) => writeJson(join(directory, name), receipts[index])));
  await writeJson(join(directory, "reproducibility.json"), { comparisons: names, byteForByte: true, buildReceipts });
  await writeChecksums(directory, [...names, "build.json", "reproducibility.json", ...buildReceipts]);
  if (process.env.GITHUB_OUTPUT) {
    await writeFile(process.env.GITHUB_OUTPUT, `sha256=${first.package.sha256}\nfilename=${first.package.name}\n`, { flag: "a" });
  }
  console.log(JSON.stringify(first));
}

function checkRuntime(platform, arch) {
  assert.ok(platforms.includes(`${platform}-${arch}`), "Unknown release validation platform.");
  assert.equal(process.platform, platform, "Unexpected OS for release validation.");
  assert.equal(process.arch, arch, "Unexpected architecture for release validation.");
  assert.equal(process.version, nodeVersion, "Unexpected Node version.");
}

async function checkPackage(directory, filename, sha256) {
  assert.match(filename, packagePattern);
  assert.match(sha256, /^[a-f0-9]{64}$/u);
  assert.equal((await identify(directory, filename)).sha256, sha256, "Release package digest differs.");
}

function verifyBuildReceipts(receipts, buildRecord) {
  for (const receipt of receipts) {
    assert.deepEqual(receipt.build, buildRecord);
    assert.ok(typeof receipt.runIdentity === "string" && receipt.runIdentity.length, "A clean build receipt has no run identity.");
  }
  assert.notEqual(receipts[0].runIdentity, receipts[1].runIdentity, "Independent jobs require different build receipt identities.");
}

async function assemble(commit, artifactDirectory, receiptsDirectory, directory) {
  checkTools();
  const buildRecord = await verifiedBuild(artifactDirectory, commit);
  assert.equal(buildRecord.tree, sourceTree(commit), "Release package refers to a different source tree.");
  const reproduced = await json(join(artifactDirectory, "reproducibility.json"));
  assert.deepEqual(reproduced, { comparisons: [buildRecord.package.name, buildRecord.source.name], byteForByte: true, buildReceipts });
  verifyBuildReceipts(await Promise.all(buildReceipts.map((name) => json(join(artifactDirectory, name)))), buildRecord);
  const receipts = [];
  for (const id of platforms) {
    const receiptName = `receipt-${id}.json`;
    const receipt = await json(join(receiptsDirectory, `ta-receipt-${id}`, receiptName));
    const [platform, arch] = id.split("-");
    assert.deepEqual([receipt.platform, receipt.arch, receipt.node, receipt.artifactSha256],
      [platform, arch, nodeVersion, buildRecord.package.sha256], `Acceptance receipt differs for ${id}.`);
    receipts.push({ id, receiptName });
  }
  const scratch = await mkdtemp(join(tmpdir(), "ta-release-sbom-"));
  try {
    const { name, sha256, bytes } = buildRecord.package;
    const tarball = resolve(artifactDirectory, name);
    const manifest = JSON.parse(command("tar", ["-xOzf", tarball, "package/package.json"]));
    await writeJson(join(scratch, "package.json"), { name: "ta-release-sbom-consumer", version: "1.0.0", private: true });
    npm(["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--omit=dev", tarball], scratch);
    const generated = JSON.parse(npm(["sbom", "--offline", "--omit=dev", "--sbom-format=cyclonedx"], scratch));
    const root = generated.components.find((component) => component.name === manifest.name && component.version === manifest.version);
    assert.ok(root, "The SBOM has no component for the exact package.");
    delete root.externalReferences;
    root.hashes = [{ alg: "SHA-256", content: sha256 }];
    const runtimeSbom = { bomFormat: generated.bomFormat, specVersion: generated.specVersion, version: generated.version,
      metadata: { tools: generated.metadata.tools, component: root },
      components: generated.components.filter((component) => component !== root),
      dependencies: generated.dependencies.filter(({ ref }) => ref !== generated.metadata.component["bom-ref"]) };
    await mkdir(directory, { recursive: true });
    const shared = [name, buildRecord.source.name, "build.json", "reproducibility.json", ...buildReceipts];
    await Promise.all(shared.map((file) => cp(join(artifactDirectory, file), join(directory, file), { errorOnExist: true, force: false })));
    await Promise.all(receipts.map(({ id, receiptName }) => cp(join(receiptsDirectory, `ta-receipt-${id}`, receiptName),
      join(directory, receiptName), { errorOnExist: true, force: false })));
    await writeJson(join(directory, "runtime-npm-sbom.cdx.json"), runtimeSbom);
    await writeJson(join(directory, "release-evidence.json"), { schemaVersion: 1, source: { commit, tree: buildRecord.tree, archive: buildRecord.source },
      package: { name, sha256, bytes }, toolchain: buildRecord.toolchain, reproducibility: "reproducibility.json",
      sbom: { scope: "Installed npm runtime dependencies; external runtimes and build dependencies are outside this scope.",
        file: "runtime-npm-sbom.cdx.json" }, receipts });
    await writeChecksums(directory, [...shared, "runtime-npm-sbom.cdx.json", "release-evidence.json", ...receipts.map(({ receiptName }) => receiptName)]);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

const [mode, ...args] = process.argv.slice(2);
if (mode === "build" && (args.length === 2 || args.length === 3)) await build(...args);
else if (mode === "compare" && args.length === 4) await compare(...args);
else if (mode === "runtime" && args.length === 2) checkRuntime(...args);
else if (mode === "check-package" && args.length === 3) await checkPackage(...args);
else if (mode === "assemble" && args.length === 4) await assemble(...args);
else throw new Error("Expected build <commit> <output> [--offline], compare <commit> <build-a> <build-b> <output>, runtime <platform> <arch>, check-package <dir> <filename> <sha256>, or assemble <commit> <artifact-dir> <receipt-dir> <output>.");
