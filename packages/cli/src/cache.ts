import { randomUUID } from "node:crypto";
import { mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Deps } from "./types.ts";

export function cacheDir(deps: Deps): string {
  return join(deps.env.XDG_CACHE_HOME || join(deps.homedir, ".cache"), "hx");
}

export const safeCacheKey = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_");

/** Readers see a complete old or new value. Each writer owns only its own staging file. */
export async function publishJson(path: string, value: unknown): Promise<void> {
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(tmp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

export async function cachedJson(path: string, maxBytes: number): Promise<unknown> {
  try {
    const file = await open(path, "r");
    try {
      const st = await file.stat();
      if (st.isFile() && st.size <= maxBytes) return JSON.parse(await file.readFile("utf8"));
    } finally { await file.close(); }
  } catch { /* missing, unreadable or damaged cache */ }
}
