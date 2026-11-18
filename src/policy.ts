import { readFile } from "node:fs/promises";

import type { Policy } from "./types.ts";

export function parsePolicy(value: unknown): Policy {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).length !== 1 ||
    !("namedReexports" in value) ||
    typeof value.namedReexports !== "boolean"
  ) {
    throw new Error("A policy must be an object with a single boolean namedReexports.");
  }
  return { namedReexports: value.namedReexports };
}

export async function readPolicy(path: string | URL): Promise<Policy> {
  return parsePolicy(JSON.parse(await readFile(path, "utf8")));
}
