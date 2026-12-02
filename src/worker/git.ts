import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface Rename {
  from: string;
  to: string;
}

/** Parses `git ... --name-status` output, keeping rename lines such as "R087\told/path\tnew/path". */
export function parseRenames(nameStatus: string): Rename[] {
  const out: Rename[] = [];
  for (const line of nameStatus.split("\n")) {
    const match = /^R\d*\t([^\t]+)\t([^\t]+)$/.exec(line.trimEnd());
    if (match && match[1] !== match[2]) out.push({ from: match[1], to: match[2] });
  }
  return out;
}

/**
 * Files renamed in a repository since a point in time: committed renames plus
 * staged ones. Paths are relative to the repository root. Returns nothing when
 * the directory is not a repository or git is unavailable.
 */
export function detectRenames(root: string, sinceMs: number): Rename[] {
  const git = (args: string[]): string => {
    try {
      return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      return "";
    }
  };
  const since = new Date(sinceMs).toISOString();
  const committed = git(["log", `--since=${since}`, "-M", "--diff-filter=R", "--name-status", "--format="]);
  const staged = git(["diff", "--cached", "-M", "--diff-filter=R", "--name-status"]);
  // Oldest first, so a file renamed twice forms a chain in order.
  const all = [...parseRenames(committed).reverse(), ...parseRenames(staged)];
  const seen = new Set<string>();
  return all.filter((r) => {
    const key = `${r.from}\t${r.to}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// How many modified or untracked files are looked at. A tree with more than this has changed anyway.
const MAX_CHANGED_FILES = 2_000;

/**
 * Whether a repository's files were written since a point in time: a commit was made, or a modified
 * or untracked file (ignored files aside) was saved. This is how an edit made through the shell is
 * seen, which no file tool reports. False when the directory is not a repository or git is unavailable.
 */
export function changedSince(root: string, sinceMs: number): boolean {
  const git = (args: string[]): string => {
    try {
      return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 * 1024 * 1024 });
    } catch {
      return "";
    }
  };
  // Commit times are whole seconds, so a commit in the second the period began counts.
  const committed = Number(git(["log", "-1", "--format=%ct"]).trim());
  if (Number.isFinite(committed) && committed > 0 && (committed + 1) * 1000 > sinceMs) return true;
  const files = git(["ls-files", "--modified", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean);
  if (files.length > MAX_CHANGED_FILES) return true;
  for (const file of files) {
    try {
      if (fs.statSync(path.join(root, file)).mtimeMs >= sinceMs) return true;
    } catch {
      // Deleted since it was listed.
    }
  }
  return false;
}
