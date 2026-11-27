import fs from "node:fs";
import path from "node:path";
import { squash } from "../core/anchors.ts";
import type { CodeProbe } from "../core/anchors.ts";

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_CACHED = 200;

/**
 * Reads project files for comparison with code anchors. A file is read again
 * only when its size or modification time changed, so a session that keeps
 * opening the same files costs one read each.
 */
export function createCodeProbe(): CodeProbe {
  const cache = new Map<string, { mtimeMs: number; size: number; squashed: string }>();
  return (root, relative) => {
    const file = path.resolve(root, relative);
    // A path that leaves the project is not ours to read.
    if (file !== root && !file.startsWith(root.replace(/\/+$/, "") + path.sep)) return null;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ENOENT" || (err as NodeJS.ErrnoException).code === "ENOTDIR" ? undefined : null;
    }
    if (!stat.isFile() || stat.size > MAX_BYTES) return null;
    const cached = cache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.squashed;
    let squashed: string;
    try {
      squashed = squash(fs.readFileSync(file, "utf8"));
    } catch {
      return null;
    }
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value as string);
    cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, squashed });
    return squashed;
  };
}
