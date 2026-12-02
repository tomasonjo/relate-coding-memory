import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildSequences, injectedContext, injectedSummary } from "../eval/swe-cl/run.ts";

const raw = (id: string, created: string, files: string[]) => ({
  metadata: { instance_id: id, repo: "o/r", base_commit: `c-${id}`, created_at: created },
  task: { problem_statement: `issue ${id}` },
  continual_learning: { modified_files: files },
});

test("SWE-Bench-CL tasks run in the order their issues were filed, linked to earlier tasks on the same files", () => {
  // The dataset's own order groups by difficulty first; the eval uses the filing date alone.
  const data = {
    sequences: [
      { repo: "o/r", tasks: [raw("c", "2021-01-01T00:00:00", ["a.py", "b.py"]), raw("a", "2019-01-01T00:00:00", ["a.py"]), raw("b", "2020-01-01T00:00:00", ["z.py"]), raw("d", "2022-01-01T00:00:00", ["b.py"])] },
      { repo: "o/other", tasks: [] },
    ],
  };
  const [sequence] = buildSequences(data, ["o/r"]);
  assert.deepEqual(sequence!.tasks.map((t) => [t.instance_id, t.position]), [["a", 0], ["b", 1], ["c", 2], ["d", 3]]);
  // Only earlier tasks count: "a" shares a.py with the later "c", but nothing before "a" exists.
  assert.deepEqual(sequence!.tasks.map((t) => t.related), [[], [], ["a"], ["c"]]);
  assert.equal(buildSequences(data, ["o/r"], 2)[0]!.tasks.length, 2);
  assert.throws(() => buildSequences(data, ["o/missing"]), /no sequence/);
});

test("the context hooks handed a solver is read back from its transcript, with the event that handed it over", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swe-cl-"));
  const transcript = path.join(dir, "transcript.jsonl");
  const hook = (event: string, text: string) =>
    JSON.stringify({ type: "attachment", attachment: { type: "hook_success", hookEvent: event, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }) } });
  fs.writeFileSync(
    transcript,
    [
      hook("SessionStart", "# Memory\n- [fact #1] something about docs/conf.py"),
      JSON.stringify({ type: "user", message: { content: "additionalContext in a prompt is not hook context" } }),
      "not json",
      JSON.stringify({ type: "attachment", attachment: { type: "hook_success", hookEvent: "PreToolUse", stdout: "" } }),
      hook("PreToolUse", "Memory about src/a.py: ..."),
    ].join("\n"),
  );
  assert.deepEqual(injectedContext(transcript).map((p) => p.event), ["SessionStart", "PreToolUse"]);
  const summary = injectedSummary(transcript, ["src/a.py"]);
  assert.deepEqual({ ...summary, chars: undefined }, { pieces: 2, chars: undefined, atStart: 1, onFiles: 1, mentionsFixFile: true, mentionsFixFileAtStart: false });
  assert.deepEqual(injectedContext(path.join(dir, "missing.jsonl")), []);
});
