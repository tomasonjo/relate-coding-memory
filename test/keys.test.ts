import assert from "node:assert/strict";
import { test } from "node:test";
import { entityKey, normalizeFilePath } from "../src/core/keys.ts";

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
