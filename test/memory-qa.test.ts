import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { grade, QUESTIONS } from "../eval/memory-qa/fixture.ts";
import { analyse } from "../eval/memory-qa/run.ts";

test("a memory Q&A transcript is read for tools, the skill, the answer and tokens", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-qa-"));
  const file = path.join(dir, "transcript.jsonl");
  const assistant = (id: string, content: unknown[], usage = { input_tokens: 10, output_tokens: 5 }) => JSON.stringify({ type: "assistant", message: { id, content, usage } });
  fs.writeFileSync(
    file,
    [
      JSON.stringify({ type: "attachment", attachment: { type: "skill_listing", content: "- plugin_relate-coding-memory_memory:using-project-memory: How to use..." } }),
      assistant("m1", [{ type: "tool_use", name: "Skill", input: { skill: "plugin_relate-coding-memory_memory:using-project-memory" } }]),
      // The same API message written twice counts its usage once.
      assistant("m2", [{ type: "tool_use", name: "mcp__plugin_relate-coding-memory_memory__search", input: { query: "tax" } }]),
      assistant("m2", [{ type: "tool_use", name: "ToolSearch", input: {} }]),
      JSON.stringify({ type: "assistant", isSidechain: true, message: { id: "s", content: [{ type: "text", text: "from a subagent" }] } }),
      assistant("m3", [{ type: "text", text: "Tax is rounded per line item; it used to be on the total." }]),
    ].join("\n"),
  );
  const a = analyse(file);
  assert.equal(a.memoryCalls, 1);
  assert.equal(a.toolSearch, 1);
  assert.equal(a.skillOffered, true);
  assert.equal(a.skillLoaded, true);
  assert.equal(a.answer, "Tax is rounded per line item; it used to be on the total.");
  assert.deepEqual(a.tokens, { input: 30, cacheRead: 0, cacheWrite: 0, output: 15 });
  assert.equal(grade(a.answer, QUESTIONS.find((q) => q.id === "tax")!), true);
});
