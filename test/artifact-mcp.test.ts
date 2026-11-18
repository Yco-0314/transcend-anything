import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const entry = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const _meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };

async function server(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "ta-mcp-test-"));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const child = spawn(process.execPath, [entry, "--workspace", workspace, "mcp"], { stdio: ["pipe", "pipe", "pipe"] });
  const closed = once(child, "close");
  child.stdin.on("error", () => {});
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  t.after(async () => {
    child.kill();
    await closed;
    await rm(root, { recursive: true, force: true });
  });
  let id = 0;
  const write = (message: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  async function receive() {
    const line = await lines.next();
    assert.equal(line.done, false, "server stopped before responding");
    const value = JSON.parse(line.value);
    assert.equal(value.jsonrpc, "2.0");
    return value;
  }
  async function request(method: string, params?: object) {
    write({ id: ++id, method, params });
    const response = await receive();
    assert.equal(response.id, id);
    return response;
  }
  const call = (name: string, args: object) => request("tools/call", { _meta, name, arguments: args });
  const initialize = async (version = "2025-11-25") => {
    const response = await request("initialize", { protocolVersion: version, capabilities: {}, clientInfo: { name: "test", version: "1" } });
    write({ method: "notifications/initialized" });
    return response;
  };
  return { workspace, root, request, call, write, receive, initialize, child, closed };
}

test("MCP negotiates legacy initialization and modern stateless discovery", { timeout: 10_000 }, async (t) => {
  const legacy = await server(t);
  assert.equal((await legacy.request("tools/list")).error.code, -32602);
  const initialized = await legacy.initialize("2025-06-18");
  assert.equal(initialized.result.protocolVersion, "2025-06-18");
  assert.ok(initialized.result.capabilities.tools);
  const listed = await legacy.request("tools/list");
  assert.equal(listed.result.resultType, undefined);
  assert.deepEqual(listed.result.tools.map(({ name }) => name), ["artifact_capabilities", "artifact_capture", "artifact_evidence"]);
  assert.deepEqual((await legacy.request("ping")).result, {});
  legacy.child.stdin.end();
  assert.deepEqual(await legacy.closed, [0, null]);

  const modern = await server(t);
  const rejected = await modern.request("server/discover", { _meta: { ..._meta, "io.modelcontextprotocol/protocolVersion": "2099-01-01" } });
  assert.equal(rejected.error.code, -32022);
  assert.ok(rejected.error.data.supported.includes("2026-07-28"));
  const discovery = await modern.request("server/discover", { _meta });
  assert.equal(discovery.result.resultType, "complete");
  assert.ok(discovery.result.supportedVersions.includes("2026-07-28"));
  const listing = await modern.request("tools/list", { _meta });
  assert.equal(listing.result.resultType, "complete");
  assert.deepEqual(listing.result.tools, listed.result.tools);
  assert.equal((await modern.request("tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } })).error.code, -32602);
});

test("MCP pages and verifies a sealed capture after deleting its Unicode source", { timeout: 10_000 }, async (t) => {
  const { workspace, call } = await server(t);
  const modules = join(workspace, "modules");
  await mkdir(modules);
  await writeFile(join(modules, "entry.js"), 'import { item } from "./样本.js";\nexport const value = item;\n');
  await writeFile(join(modules, "样本.js"), "export const item = 7;\n");
  const catalog = await call("artifact_capabilities", {});
  assert.ok(catalog.result.structuredContent.capabilities.some(({ id }) => id === "analyze-javascript-application"));
  const saved = await call("artifact_capture", { capability: "analyze-javascript-application", path: "modules" });
  const { captureId, capture } = saved.result.structuredContent;
  assert.deepEqual(Object.keys(saved.result.structuredContent).sort(), ["capture", "captureId"]);
  assert.equal(saved.result.resultType, "complete");
  assert.match(captureId, /^artifact-capture-[a-zA-Z0-9]+$/);
  assert.equal(JSON.parse(saved.result.content[0].text).captureId, captureId);
  await rm(modules, { recursive: true });
  let evidence = "";
  let offset: number | null = 0;
  while (offset !== null) {
    const response = await call("artifact_evidence", { captureId, offset, maxBytes: 101 });
    const page = response.result.structuredContent;
    assert.equal(page.offset, offset);
    assert.equal(page.evidenceSha256, capture.evidenceSha256);
    assert.ok(Buffer.byteLength(page.text) <= 101);
    assert.equal(page.text.includes("\ufffd"), false);
    evidence += page.text;
    if (page.nextOffset !== null) assert.ok(page.nextOffset > offset);
    offset = page.nextOffset;
  }
  assert.equal(Buffer.byteLength(evidence), capture.evidenceBytes);
  assert.equal(createHash("sha256").update(evidence).digest("hex"), capture.evidenceSha256);
  assert.ok(evidence.includes("样本.js"));
  await writeFile(join(workspace, "runs", captureId, "evidence.json"), evidence + " ");
  const damaged = await call("artifact_evidence", { captureId });
  assert.equal(damaged.result.isError, true);
  assert.match(damaged.result.content[0].text, /digest/u);
});

test("MCP can return the exact sealed evidence in the capture response within a caller's byte budget", { timeout: 10_000 }, async (t) => {
  const { workspace, call, initialize, request } = await server(t);
  await initialize();
  const listed = await request("tools/list");
  const schema = listed.result.tools.find(({ name }) => name === "artifact_capture").inputSchema;
  assert.deepEqual(schema.properties.inlineEvidenceLimit, { type: "integer", minimum: 1, maximum: 16384 });
  const name = "张量.safetensors";
  const header = Buffer.from(JSON.stringify({ "数值": { dtype: "U8", shape: [1], data_offsets: [0, 1] } }));
  const length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(header.length));
  await writeFile(join(workspace, name), Buffer.concat([length, header, Buffer.of(3)]));
  const args = { capability: "inspect-model-artifact", path: name };
  for (const invalid of [0, -1, 1.5, 16385, null, "8"]) {
    assert.equal((await call("artifact_capture", { ...args, inlineEvidenceLimit: invalid })).result.isError, true);
  }
  assert.deepEqual(await readdir(workspace), [name]);
  const small = (await call("artifact_capture", { ...args, inlineEvidenceLimit: 1 })).result.structuredContent;
  assert.equal(small.inlineEvidence, null);
  const size = small.capture.evidenceBytes;
  const almost = (await call("artifact_capture", { ...args, inlineEvidenceLimit: size - 1 })).result.structuredContent;
  assert.equal(almost.inlineEvidence, null);
  const result = (await request("tools/call", { name: "artifact_capture", arguments: { ...args, inlineEvidenceLimit: size } })).result;
  const { captureId, capture, inlineEvidence } = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  await rm(join(workspace, name));
  const bytes = await readFile(join(workspace, "runs", captureId, "evidence.json"));
  assert.equal(bytes.length, size);
  assert.ok(inlineEvidence.text.includes("数值"));
  assert.deepEqual(inlineEvidence, {
    sizeBytes: size, evidenceSha256: createHash("sha256").update(bytes).digest("hex"), text: bytes.toString("utf8"),
  });
  assert.equal(inlineEvidence.evidenceSha256, capture.evidenceSha256);
  for (const id of [small.captureId, captureId]) {
    const page = (await call("artifact_evidence", { captureId: id })).result.structuredContent;
    assert.equal(page.text, inlineEvidence.text);
    assert.equal(page.nextOffset, null);
  }
});

test("MCP rejects outside-root reads, symlink components, unknown tools and malformed frames", { timeout: 10_000 }, async (t) => {
  const { child, workspace, root, request, call, receive } = await server(t);
  await writeFile(join(root, "owned.bin"), Buffer.from([1, 2, 3]));
  await symlink(root, join(workspace, "link"), "dir");
  const capture = (path: string) => call("artifact_capture", { capability: "inspect-artifact", path });
  for (const path of ["../owned.bin", join(root, "owned.bin"), "link/owned.bin"]) {
    const response = await capture(path);
    assert.equal(response.result.isError, true);
    assert.equal(JSON.stringify(response).includes(root), false);
  }
  const name = await call("not_a_tool", {});
  assert.equal(name.error.code, -32602);
  const invalidCapture = await call("artifact_evidence", { captureId: "../owned.bin" });
  assert.equal(invalidCapture.result.isError, true);
  const invalidArgs = await call("artifact_capabilities", { bogus: true });
  assert.equal(invalidArgs.result.isError, true);
  child.stdin.write("{x}\n");
  assert.equal((await receive()).error.code, -32700);
  child.stdin.write(Buffer.from([0xff, 10]));
  assert.equal((await receive()).error.code, -32700);
  child.stdin.write(" ".repeat(100_000) + "\n");
  assert.equal((await receive()).error.code, -32700);
  assert.equal((await request("ping", { _meta })).error.code, -32601);
  assert.equal((await request("server/discover", { _meta })).result.resultType, "complete");
});

test("MCP cancellation before sealing drops the response and tentative capture", { timeout: 10_000 }, async (t) => {
  const { workspace, child, receive, closed } = await server(t);
  await mkdir(join(workspace, "runs"));
  await writeFile(join(workspace, "sample.wasm"), Buffer.from("0061736d01000000", "hex"));
  const call = { jsonrpc: "2.0", id: "cancel-this", method: "tools/call",
    params: { _meta, name: "artifact_capture", arguments: { capability: "inspect-wasm-interface", path: "sample.wasm" } } };
  const concurrent = { jsonrpc: "2.0", id: 14, method: "tools/call",
    params: { _meta, name: "artifact_capabilities", arguments: {} } };
  const cancel = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: call.id } };
  const discover = { jsonrpc: "2.0", id: 15, method: "server/discover", params: { _meta } };
  child.stdin.end([call, concurrent, cancel, discover].map((line) => JSON.stringify(line)).join("\n") + "\n");
  const busy = await receive();
  assert.equal(busy.id, concurrent.id);
  assert.equal(busy.result.isError, true);
  assert.match(busy.result.content[0].text, /in progress/u);
  assert.equal((await receive()).id, discover.id);
  assert.deepEqual(await closed, [0, null]);
  assert.deepEqual(await readdir(join(workspace, "runs")), []);
});
