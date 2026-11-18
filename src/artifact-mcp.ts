import { lstat } from "node:fs/promises";
import type { Readable, Writable } from "node:stream";

import { artifactTools, callArtifactTool, isRecord } from "./artifact-mcp-tools.ts";

const modernVersion = "2026-07-28";
const legacyVersions = ["2025-11-25", "2025-06-18"];
const protocolField = "io.modelcontextprotocol/protocolVersion";
const clientCapabilitiesField = "io.modelcontextprotocol/clientCapabilities";
const maxFrameBytes = 64 * 1024;

async function* readFrames(input: Readable) {
  const frame = Buffer.allocUnsafe(maxFrameBytes);
  let length = 0;
  let exceeded = false;
  for await (const data of input) {
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      if (length + end - start > maxFrameBytes) exceeded = true;
      if (!exceeded) length += chunk.copy(frame, length, start, end);
      if (newline !== -1) {
        yield exceeded ? null : frame.subarray(0, length);
        length = 0;
        exceeded = false;
      }
      start = end + 1;
    }
  }
  if (length || exceeded) yield null;
}

type RequestId = string | number;
function isRequestId(value: unknown): value is RequestId {
  return typeof value === "string" || typeof value === "number" && Number.isSafeInteger(value);
}

export async function serveArtifactMcp(workspace: string, version: string, input: Readable, output: Writable) {
  if (!(await lstat(workspace)).isDirectory()) throw new Error("MCP workspace must be a local directory.");
  const serverInfo = { name: "transcend-anything", version };
  const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const capabilities = { tools: {} };
  const send = (payload: object) => new Promise<void>((resolve, reject) => {
    output.write(JSON.stringify({ jsonrpc: "2.0", ...payload }) + "\n", (error) => error ? reject(error) : resolve());
  });
  const fault = (id: RequestId | null, code: number, message: string, data?: object) => send({ id, error: { code, message, data } });
  const success = (id: RequestId, result: object, modern: boolean) => send({ id, result: modern
    ? { resultType: "complete", ...result, _meta: { "io.modelcontextprotocol/serverInfo": serverInfo } } : result });
  const discoveryCache = { ttlMs: 300_000, cacheScope: "private" };
  let legacy: "uninitialized" | "awaiting-notification" | "ready" = "uninitialized";
  let active: { id: RequestId; controller: AbortController; done: Promise<void> } | undefined;
  let writeError: unknown;
  const disconnect = (error: unknown) => {
    writeError = error;
    active?.controller.abort();
    input.destroy();
  };
  output.on("error", disconnect);
  try {
    for await (const frame of readFrames(input)) {
      let message: unknown;
      try {
        if (frame === null) throw new Error("Invalid frame length.");
        message = JSON.parse(textDecoder.decode(frame));
      } catch {
        await fault(null, -32700, "Malformed UTF-8 JSON frame or maximum frame size exceeded.");
        continue;
      }
      if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string"
          || Object.hasOwn(message, "id") && !isRequestId(message.id)) {
        await fault(null, -32600, "Invalid JSON-RPC request.");
        continue;
      }
      const { id, method, params: suppliedParams } = message;
      if (!isRequestId(id)) {
        if (method === "notifications/initialized" && legacy === "awaiting-notification") legacy = "ready";
        if (method === "notifications/cancelled" && active && isRecord(suppliedParams) && suppliedParams.requestId === active.id) {
          active.controller.abort();
        }
        continue;
      }
      if (suppliedParams !== undefined && !isRecord(suppliedParams)) {
        await fault(id, -32602, "Request params must be an object.");
        continue;
      }
      const params = isRecord(suppliedParams) ? suppliedParams : {};
      const meta = isRecord(params._meta) ? params._meta : {};
      const modern = method === "server/discover" || Object.hasOwn(meta, protocolField);
      if (modern) {
        const requested = meta[protocolField];
        if (typeof requested !== "string" || !isRecord(meta[clientCapabilitiesField])) {
          await fault(id, -32602, "Request metadata must declare a protocol version and client capabilities.");
          continue;
        }
        if (requested !== modernVersion) {
          await fault(id, -32022, "Unsupported protocol version", { supported: [modernVersion, ...legacyVersions], requested });
          continue;
        }
      } else if (method === "initialize") {
        if (legacy !== "uninitialized" || typeof params?.protocolVersion !== "string" || !isRecord(params.capabilities)
            || !isRecord(params.clientInfo) || typeof params.clientInfo.name !== "string" || typeof params.clientInfo.version !== "string") {
          await fault(id, -32602, "Invalid initialize request.");
          continue;
        }
        legacy = "awaiting-notification";
        const protocolVersion = legacyVersions.includes(params.protocolVersion) ? params.protocolVersion : legacyVersions[0];
        await success(id, { protocolVersion, capabilities, serverInfo }, false);
        continue;
      } else if (legacy !== "ready" && method !== "ping") {
        await fault(id, -32602, "Initialize the session or declare modern MCP request metadata.");
        continue;
      }

      if (method === "server/discover") {
        await success(id, { supportedVersions: [modernVersion, ...legacyVersions], capabilities, ...discoveryCache }, true);
      } else if (method === "ping" && !modern) {
        await success(id, {}, false);
      } else if (method === "tools/list") {
        if (params?.cursor !== undefined) {
          await fault(id, -32602, "Unknown tools cursor.");
          continue;
        }
        await success(id, { tools: artifactTools, ...(modern ? discoveryCache : {}) }, modern);
      } else if (method === "tools/call") {
        const name = params?.name;
        const args = params?.arguments === undefined ? {} : params.arguments;
        if (typeof name !== "string" || !artifactTools.some((tool) => tool.name === name) || !isRecord(args)) {
          await fault(id, -32602, "Unknown tool or invalid tool arguments.");
          continue;
        }
        if (active) {
          await success(id, { content: [{ type: "text", text: "An artifact call is in progress. Retry after it completes." }],
            isError: true }, modern);
          continue;
        }
        const controller = new AbortController();
        const done = callArtifactTool(workspace, name, args, controller.signal).then(async (result) => {
          if (!controller.signal.aborted) await success(id, result, modern);
        }).catch(disconnect).finally(() => {
          active = undefined;
        });
        active = { id, controller, done };
      } else {
        await fault(id, -32601, "Unknown MCP method.");
      }
    }
  } finally {
    await active?.done;
    output.off("error", disconnect);
  }
  if (writeError) throw writeError;
}
