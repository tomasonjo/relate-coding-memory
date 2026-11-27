import { execFileSync } from "node:child_process";
import path from "node:path";

export interface ProjectRef {
  /** Absolute path of the project root. */
  root: string;
  /** Project key: the name of the repository's main directory. */
  project: string;
}

export type ProjectResolver = (cwd: string) => ProjectRef;

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).trim();
}

/**
 * Maps a working directory to its project.
 *
 * The root is the git top level, so every subdirectory of a checkout is one project.
 * The key comes from the repository rather than the checkout: linked worktrees of one
 * repository (which agent tools create freely, under generated names) share its memory.
 */
export function createProjectResolver(): ProjectResolver {
  const cache = new Map<string, ProjectRef>();
  return (cwd) => {
    const cached = cache.get(cwd);
    if (cached) return cached;
    let root = cwd;
    let home = cwd;
    try {
      root = git(cwd, ["rev-parse", "--show-toplevel"]) || cwd;
      home = root;
      // For a linked worktree this is the main repository's .git directory; for a normal checkout, its own.
      const common = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
      if (path.basename(common) === ".git") home = path.dirname(common);
    } catch {
      // Not a git repository: the directory itself is the project.
    }
    const ref = { root, project: path.basename(home) || "unknown" };
    cache.set(cwd, ref);
    return ref;
  };
}
