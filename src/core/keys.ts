import path from "node:path";
import type { EntityRef } from "./types.ts";

/**
 * Canonical form of a file path inside a project: POSIX separators, relative
 * to the project root, no leading "./". Paths outside the root are kept
 * absolute so two different files can never collide.
 */
export function normalizeFilePath(filePath: string, root?: string): string {
  let p = filePath.trim().replaceAll("\\", "/");
  if (root) {
    const r = root.replaceAll("\\", "/").replace(/\/+$/, "");
    if (p === r) return ".";
    if (p.startsWith(r + "/")) p = p.slice(r.length + 1);
  }
  const absolute = p.startsWith("/");
  p = path.posix.normalize(p);
  if (!absolute) p = p.replace(/^(\.\/)+/, "");
  return p;
}

export function fileKey(project: string, normalizedPath: string): string {
  return `${project}:${normalizedPath}`;
}

/**
 * Deterministic entity key. Two mentions get the same key only when they are
 * certainly the same thing; fuzzy matching is a later, reversible step.
 */
export function entityKey(project: string, ref: EntityRef): string {
  const name = ref.name.trim();
  switch (ref.kind) {
    case "symbol":
      // A symbol name alone is ambiguous across files, so the defining file is part of the key when known.
      return ref.definedIn ? `${project}:symbol:${ref.definedIn}#${name}` : `${project}:symbol:${name}`;
    case "dependency":
    case "module":
    case "command":
      return `${project}:${ref.kind}:${name.toLowerCase()}`;
    case "config":
    case "error":
      return `${project}:${ref.kind}:${name}`;
  }
}
