import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { RelateMemoryStore } from "../src/store/relate-store.ts";

const storeModule = path.resolve(import.meta.dirname, "../src/store/relate-store.ts");

// The Node client has no close(), so a store is only released when its process exits.
// Each step that needs its own handle therefore runs in a child process.
function inChild(dir: string, body: string) {
  const script = `
    import { RelateMemoryStore } from ${JSON.stringify(storeModule)};
    try {
      const store = RelateMemoryStore.open(${JSON.stringify(dir)});
      ${body}
    } catch (err) {
      console.log(JSON.stringify({ error: err.name, code: err.code }));
    }
    process.exit(0);
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim().split("\n").pop() as string);
}

test("memories survive a process exit, and a second writer is refused with a clear error", () => {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), "memstore-")), "store");
  try {
    const written = inChild(
      dir,
      `store.startSession({ id: "s", project: "p", host: "claude-code", startedAt: 1 });
       const k = store.addMemory({ type: "knowledge", kind: "decision", project: "p", title: "t", narrative: "n", statement: "Keep it", sessionId: "s" });
       console.log(JSON.stringify({ id: k.id }));`,
    );
    assert.deepEqual(written, { id: 1 });

    const store = RelateMemoryStore.open(dir);
    const [memory] = store.getMemories([1]);
    assert.equal(memory.type === "knowledge" && memory.statement, "Keep it");
    // The id sequence continues after reopen.
    assert.equal(store.addMemory({ type: "event", kind: "change", project: "p", title: "next", narrative: "" }).id, 2);

    // This process still holds the store, so another process must not get in.
    assert.deepEqual(inChild(dir, `console.log(JSON.stringify({ opened: true }));`), { error: "MemoryStoreError", code: "locked" });
  } finally {
    rmSync(path.dirname(dir), { recursive: true, force: true });
  }
});
