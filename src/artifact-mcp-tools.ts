import { lstat, realpath } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";

import { artifactCapabilities, captureArtifact, readArtifactCapture } from "./artifact-capture.ts";

type Fields = Record<string, unknown>;
const maxPageBytes = 16 * 1024;
const captureIdPattern = /^artifact-capture-[A-Za-z0-9]{6}$/u;
const stringField = (maxLength: number) => ({ type: "string", minLength: 1, maxLength });
const inputSchema = (properties: Fields, required: string[] = []) => ({
  type: "object", properties, required, additionalProperties: false,
});
const readOnly = { readOnlyHint: true, openWorldHint: false };

export const artifactTools = [
  {
    name: "artifact_capabilities",
    description: "List TA's local offline artifact profiles and evidence limits.",
    inputSchema: inputSchema({}),
    annotations: readOnly,
  },
  {
    name: "artifact_capture",
    description: "Seal evidence for a workspace artifact. Set inlineEvidenceLimit to receive the full evidence when it fits, or read the archive with artifact_evidence. Some profiles require enrollment.",
    inputSchema: inputSchema({
      capability: stringField(128), path: stringField(4096),
      inlineEvidenceLimit: { type: "integer", minimum: 1, maximum: maxPageBytes },
    }, ["capability", "path"]),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "artifact_evidence",
    description: "Verify a capture and read its sealed JSON as UTF-8 pages. Begin at offset 0 and follow nextOffset until it is null.",
    inputSchema: inputSchema({
      captureId: { type: "string", pattern: captureIdPattern.source },
      offset: { type: "integer", minimum: 0 },
      maxBytes: { type: "integer", minimum: 4, maximum: maxPageBytes },
    }, ["captureId"]),
    annotations: readOnly,
  },
];

export function isRecord(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringArgument(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength && value.isWellFormed() && !value.includes("\0");
}

async function workspacePath(workspace: string, path: string) {
  const parts = path.split("/");
  if (isAbsolute(path) || /^[a-z]:/iu.test(path) || path.includes("\\") || parts.some((part) => !part || part === "." || part === "..")) {
    throw new Error("Choose an explicit path relative to the MCP workspace.");
  }
  let absolute = workspace;
  for (const part of parts) {
    absolute = join(absolute, part);
    if ((await lstat(absolute)).isSymbolicLink()) throw new Error("MCP workspace paths cannot contain symbolic links.");
  }
  if (await realpath(absolute) !== absolute) throw new Error("MCP workspace path changed during lookup.");
  return absolute;
}

function pageOf(raw: Buffer, offset: number, maxBytes: number) {
  const continued = (at: number) => at < raw.length && (raw[at] & 0xc0) === 0x80;
  if (offset > raw.length || continued(offset)) throw new Error("Offset must be a UTF-8 character boundary within the evidence.");
  let end = Math.min(raw.length, offset + maxBytes);
  while (continued(end)) end--;
  return { offset, nextOffset: end < raw.length ? end : null, text: raw.toString("utf8", offset, end) };
}

export async function callArtifactTool(workspace: string, name: string, args: Fields, signal: AbortSignal) {
  try {
    let structuredContent: Fields;
    const tool = artifactTools.find((tool) => tool.name === name);
    if (!tool || Object.keys(args).some((key) => !Object.hasOwn(tool.inputSchema.properties, key))) {
      throw new Error("Unexpected artifact tool argument.");
    }
    if (name === "artifact_capabilities") {
      structuredContent = await artifactCapabilities();
    } else if (name === "artifact_capture") {
      if (!stringArgument(args.capability, 128) || !stringArgument(args.path, 4096)) {
        throw new Error("Artifact capture requires a capability and a workspace-relative path.");
      }
      const { inlineEvidenceLimit } = args;
      if (inlineEvidenceLimit !== undefined && (typeof inlineEvidenceLimit !== "number" || !Number.isSafeInteger(inlineEvidenceLimit)
          || inlineEvidenceLimit < 1 || inlineEvidenceLimit > maxPageBytes)) {
        throw new Error("inlineEvidenceLimit must be an integer from 1 to " + maxPageBytes + ".");
      }
      const path = await workspacePath(workspace, args.path);
      const { capture, runDirectory, raw } = await captureArtifact(workspace, args.capability, path, signal);
      structuredContent = { captureId: basename(runDirectory), capture };
      if (typeof inlineEvidenceLimit === "number") {
        structuredContent.inlineEvidence = capture.evidenceBytes <= inlineEvidenceLimit
          ? { evidenceSha256: capture.evidenceSha256, sizeBytes: capture.evidenceBytes, text: raw }
          : null;
      }
    } else {
      const { captureId, offset = 0, maxBytes = maxPageBytes } = args;
      if (typeof captureId !== "string" || !captureIdPattern.test(captureId)
          || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0
          || typeof maxBytes !== "number" || !Number.isSafeInteger(maxBytes) || maxBytes < 4 || maxBytes > maxPageBytes) {
        throw new Error("Evidence requires a capture ID and an optional bounded byte offset and page size.");
      }
      const directory = await workspacePath(workspace, "runs/" + captureId);
      const { capture, evidenceBytes } = await readArtifactCapture(directory);
      structuredContent = { captureId, evidenceSha256: capture.evidenceSha256, sizeBytes: capture.evidenceBytes,
        ...pageOf(evidenceBytes, offset, maxBytes) };
    }
    return { structuredContent, content: [{ type: "text", text: JSON.stringify(structuredContent) }], isError: false };
  } catch (error) {
    const message = error instanceof Error && !("path" in error)
      ? error.message.slice(0, 2048) : "Cannot access the requested workspace artifact or capture.";
    return { content: [{ type: "text", text: message }], isError: true };
  }
}
