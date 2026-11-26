import { execFileSync } from "node:child_process";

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
