import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createProjectResolver } from "../src/worker/project.ts";

test("subdirectories and linked worktrees of a repository are one project", () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relate-coding-memory-project-")));
  try {
    const repo = path.join(tmp, "shop");
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "ignore" });
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    git(repo, "init", "-q");
    git(repo, "commit", "-q", "--allow-empty", "-m", "init");
    const worktree = path.join(tmp, "trees", "spare-x7Kq");
    git(repo, "worktree", "add", "-q", worktree);

    const resolve = createProjectResolver();
    assert.deepEqual(resolve(repo), { root: repo, project: "shop" });
    assert.deepEqual(resolve(path.join(repo, "src")), { root: repo, project: "shop" });
    // Paths stay relative to the worktree; the memory belongs to the repository.
    assert.deepEqual(resolve(worktree), { root: worktree, project: "shop" });

    const plain = path.join(tmp, "notes");
    fs.mkdirSync(plain);
    assert.deepEqual(resolve(plain), { root: plain, project: "notes" });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
