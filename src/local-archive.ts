import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

export async function readBounded(path: string, limit: number): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit) throw new Error(`Invalid regular file or byte budget exceeded: ${basename(path)}.`);
    const bytes = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw new Error(`Input changed while reading: ${basename(path)}.`);
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

export async function localRunsDirectory(workspace: string) {
  const runs = join(await realpath(workspace), "runs");
  await mkdir(runs, { recursive: true, mode: 0o700 });
  if (!(await lstat(runs)).isDirectory()) throw new Error("Artifact runs must be stored in a regular directory.");
  return runs;
}

export async function writeLocalArchive(workspace: string, prefix: string, files: Record<string, Buffer | string>, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!/^[a-z][a-z0-9-]{0,63}$/u.test(prefix)) throw new Error("Invalid local archive prefix.");
  const entries = Object.entries(files);
  if (entries.length === 0 || entries.some(([name]) => !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(name))) {
    throw new Error("Invalid local archive file name or empty archive.");
  }
  const runs = await localRunsDirectory(workspace);
  const pending = await mkdtemp(join(runs, "." + prefix + "-"));
  try {
    const writes = await Promise.allSettled(entries.map(([name, bytes]) =>
      writeFile(join(pending, name), bytes, { mode: 0o600, flag: "wx" })));
    const failed = writes.find((write) => write.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
    signal?.throwIfAborted();
    const runDirectory = join(runs, basename(pending).slice(1));
    await rename(pending, runDirectory);
    return runDirectory;
  } finally {
    await rm(pending, { recursive: true, force: true });
  }
}
