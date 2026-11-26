import { execFileSync } from "node:child_process";
import path from "node:path";

export interface ProjectRef {
  /** Absolute path of the project root. */
  root: string;
  /** Project key: the root directory's name. */
  project: string;
}

export type ProjectResolver = (cwd: string) => ProjectRef;

/** Maps a working directory to its project: the git top level when there is one, so every subdirectory of a repo is one project. */
export function createProjectResolver(): ProjectResolver {
  const cache = new Map<string, ProjectRef>();
  return (cwd) => {
    const cached = cache.get(cwd);
    if (cached) return cached;
    let root = cwd;
    try {
      root = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).trim() || cwd;
    } catch {
      // Not a git repository: the directory itself is the project.
    }
    const ref = { root, project: path.basename(root) || "unknown" };
    cache.set(cwd, ref);
    return ref;
  };
}
