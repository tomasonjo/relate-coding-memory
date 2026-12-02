import assert from "node:assert/strict";
import { test } from "node:test";
import { commandAttempts, commandNames, couldNotRun, entityKey, normalizeFilePath, pathsInCommand, squashError } from "../src/core/keys.ts";

test("file paths normalize to repo-relative POSIX form", () => {
  assert.equal(normalizeFilePath("/repo/src/a.ts", "/repo"), "src/a.ts");
  assert.equal(normalizeFilePath("/repo/src/a.ts", "/repo/"), "src/a.ts");
  assert.equal(normalizeFilePath("./src//a.ts"), "src/a.ts");
  assert.equal(normalizeFilePath("src/x/../a.ts"), "src/a.ts");
  assert.equal(normalizeFilePath("src\\win\\a.ts"), "src/win/a.ts");
  assert.equal(normalizeFilePath("/repo", "/repo"), ".");
  // Outside the root stays absolute; a sibling with a shared prefix is not inside.
  assert.equal(normalizeFilePath("/etc/hosts", "/repo"), "/etc/hosts");
  assert.equal(normalizeFilePath("/repo-two/a.ts", "/repo"), "/repo-two/a.ts");
});

test("entity keys merge only what is certainly the same thing", () => {
  assert.equal(entityKey("p", { kind: "dependency", name: " React " }), entityKey("p", { kind: "dependency", name: "react" }));
  assert.notEqual(
    entityKey("p", { kind: "symbol", name: "init", definedIn: "a.ts" }),
    entityKey("p", { kind: "symbol", name: "init", definedIn: "b.ts" }),
  );
  // Config keys and error text are case-sensitive.
  assert.notEqual(entityKey("p", { kind: "config", name: "Port" }), entityKey("p", { kind: "config", name: "PORT" }));
  assert.notEqual(entityKey("p", { kind: "module", name: "auth" }), entityKey("q", { kind: "module", name: "auth" }));
});

test("paths are picked out of shell commands", () => {
  assert.deepEqual(pathsInCommand("cat src/a.ts && head -30 ./test/a.test.ts | grep -n 'foo bar' > /tmp/out.txt", "/w"), ["src/a.ts", "test/a.test.ts", "/tmp/out.txt"]);
  assert.deepEqual(pathsInCommand("python3 - <<'EOF'\np='/w/src/queue.js'\ns=open(p).read()\nEOF", "/w"), ["src/queue.js"]);
  assert.deepEqual(pathsInCommand("git show HEAD:package.json; node --test", "/w"), ["package.json"]);
  assert.deepEqual(pathsInCommand("ls -la && git status && npm test"), []);
});

test("a command line is known by its programs and their subcommands", () => {
  assert.deepEqual(commandNames("npm test"), ["npm", "npm test"]);
  assert.deepEqual(commandNames("docker compose up -d db"), ["docker", "docker compose", "docker compose up"]);
  // Assignments and wrappers in front are not the command, and each command of a line counts.
  assert.deepEqual(commandNames("cd src && CI=1 NODE_ENV=test sudo npm test -- --runInBand | tail -5"), ["cd", "cd src", "npm", "npm test", "npm test --", "tail", "tail -5"]);
  // A flag is part of how a command is known; anything quoted, substituted or redirected is an argument.
  assert.deepEqual(commandNames("node --test test/store.test.ts"), ["node", "node --test", "node --test test/store.test.ts"]);
  assert.deepEqual(commandNames("git commit -m 'fix the cart' && echo $(date) > out.txt"), ["git", "git commit", "git commit -m", "echo"]);
  assert.deepEqual(commandNames("Make Seed"), ["make", "make seed"]);
  assert.deepEqual(commandNames("   "), []);
  assert.ok(commandNames(Array.from({ length: 40 }, (_, i) => `tool${i} run now`).join("; ")).length <= 24);
});

test("error messages are compared without case and white space", () => {
  assert.equal(squashError("  Error: connect\n   ECONNREFUSED 127.0.0.1:5433 "), "error: connect econnrefused 127.0.0.1:5433");
});

test("what a command line was trying to do leaves out the commands that only look around", () => {
  assert.deepEqual(commandAttempts("cd web && SHOP_ENV=test npm test -- test/cart.test.js 2>&1 | tail -20"), ["npm test"]);
  assert.deepEqual(commandAttempts("pytest; node --test test/a.test.ts"), ["pytest", "node --test"]);
  assert.deepEqual(commandAttempts("ls -la && cat package.json | grep name"), []);
  // The same attempt, however its arguments differ.
  assert.deepEqual(commandAttempts("make migrate"), commandAttempts("PGPORT=5433 make migrate --dry-run"));
});

test("a command that could not be run is told from one that ran and reported a failure", () => {
  assert.equal(couldNotRun("Exit code 127\nsh: jest: command not found"), "sh: jest: command not found");
  assert.equal(couldNotRun("Exit code 126"), "Exit code 126");
  assert.equal(couldNotRun('Exit code 1\nnpm error Missing script: "test"'), 'npm error Missing script: "test"');
  assert.equal(couldNotRun("make: *** No rule to make target 'seed'.  Stop."), "make: *** No rule to make target 'seed'.  Stop.");
  assert.equal(couldNotRun("Exit code 1\n3 tests failed\nAssertionError: expected 0.36"), undefined);
  assert.equal(couldNotRun("Exit code 1\npsql: error: connection refused"), undefined);
  assert.equal(couldNotRun(""), undefined);
});
