/**
 * Groups the benchmark's comparisons by the extraction batch they came out of.
 *
 *   node eval/judge-bench/batches.ts --work <dir>
 *
 * The worker extracts a session in batches: a turn, or 20 tool calls of a long one. Each new
 * knowledge item of a batch is then compared with the store in a judge call of its own.
 * batch.ts and inline.ts measure doing that in fewer calls, and both need to know which items
 * were new together. collect.ts did not log that, but the worker's log has a line for every
 * batch it finished, and every comparison has a time.
 *
 * Writes data/batches.json (the grouping, which is all batch.ts needs) and, outside this
 * repository, `<dir>/collect/batch-inputs.jsonl`: what the extraction call of each batch read.
 * Those are rebuilt by running the recorded sessions through the capture service again with
 * an extractor that only writes down what it is given, so no model is called.
 */
import fs from "node:fs";
import path from "node:path";
import type { Extractor, ExtractionContext, ToolEvent } from "../../src/core/capture.ts";
import { toWorkerRequest } from "../../src/hosts/claude-code/adapter.ts";
import { CaptureService } from "../../src/pipeline/capture.ts";
import { RelateMemoryStore } from "../../src/store/relate-store.ts";
import { parse } from "../swe-context/replay.ts";
import { BATCHES } from "./lib.ts";
import type { Batch } from "./lib.ts";

const argv = process.argv.slice(2);
const work = argv.includes("--work") ? path.resolve(argv[argv.indexOf("--work") + 1] ?? "") : undefined;
if (!work) throw new Error("usage: batches.ts --work <dir used for collect.ts>");
const collectDir = path.join(work, "collect");

/** What one extraction call read. */
export interface BatchInput {
  id: string;
  context: ExtractionContext;
  events: ToolEvent[];
}

const lines = (file: string): string[] => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : []);

/** The extraction inputs of one session, in order, from its recorded transcript. */
async function inputsOf(transcript: string, session: string, checkout: string): Promise<{ context: ExtractionContext; events: ToolEvent[] }[]> {
  const seen: { context: ExtractionContext; events: ToolEvent[] }[] = [];
  const recorder: Extractor = {
    extractMemories: async (context, events) => (seen.push({ context, events }), []),
    summarize: async () => null,
    relateKnowledge: async () => [],
  };
  const capture = new CaptureService(RelateMemoryStore.open(":memory:"), recorder, {
    resolveProject: () => ({ root: checkout, project: path.basename(checkout) }),
    ignoredToolPrefixes: ["mcp__plugin_relate-memory"],
  });
  const base = { session_id: session, cwd: checkout };
  // The same hook payloads replay.ts sends, through the same adapter, into the routes' calls (src/worker/server.ts).
  const send = async (event: string, extra: Record<string, unknown>): Promise<void> => {
    const request = toWorkerRequest(event, { ...base, hook_event_name: event, ...extra });
    if (!request) return;
    const b = request.body as Record<string, unknown>;
    const who = { sessionId: String(b.sessionId), cwd: String(b.cwd), host: String(b.host) };
    if (request.path === "/v1/session/start") capture.sessionStart(who);
    else if (request.path === "/v1/prompt") capture.prompt({ ...who, text: String(b.text) });
    else if (request.path === "/v1/tool") capture.toolUse({ ...who, toolName: String(b.toolName), toolInput: b.toolInput, toolResponse: b.toolResponse, isError: b.isError === true });
    else if (request.path === "/v1/session/stop") await capture.stop({ ...who, ...(typeof b.lastAssistantMessage === "string" ? { lastAssistantMessage: b.lastAssistantMessage } : {}) });
    else if (request.path === "/v1/session/end") await capture.end({ sessionId: who.sessionId });
  };
  await send("SessionStart", { source: "startup" });
  for (const turn of parse(transcript).turns) {
    await send("UserPromptSubmit", { prompt: turn.prompt });
    for (const call of turn.calls) {
      const tool = { tool_name: call.name, tool_input: call.input, tool_use_id: call.id };
      if (call.failed) await send("PostToolUseFailure", { ...tool, error: typeof call.response === "string" ? call.response : JSON.stringify(call.response ?? ""), is_interrupt: false });
      else await send("PostToolUse", { ...tool, tool_response: call.response ?? "" });
    }
    await send("Stop", { stop_hook_active: false, last_assistant_message: turn.closing });
  }
  await send("SessionEnd", { reason: "other" });
  await capture.idle();
  return seen;
}

const batches: Batch[] = [];
const inputs: BatchInput[] = [];
let mismatched = 0;
for (const repo of fs.readdirSync(collectDir).filter((name) => fs.existsSync(path.join(collectDir, name, "sessions.jsonl"))).sort()) {
  const dir = path.join(collectDir, repo);
  const checkout = path.join(dir, repo.split("__")[1] ?? repo);
  const taskOf = new Map(lines(path.join(dir, "sessions.jsonl")).map((l) => JSON.parse(l) as { id: string; session: string }).map((s) => [s.session, s.id]));
  // The id of a comparison is its line in the log, as in build.ts.
  const comparisons = lines(path.join(dir, "comparisons.jsonl")).map((l, index) => ({ id: `${repo}#${index}`, ...(JSON.parse(l) as { at: number; sessionId?: string; candidates: unknown[] }) }));

  const perSession = new Map<string, Batch[]>();
  let since = 0;
  for (const line of lines(path.join(dir, "data/worker.log"))) {
    const space = line.indexOf(" ");
    const at = Date.parse(line.slice(0, space));
    const rest = line.slice(space + 1);
    if (!rest.startsWith("batch extracted ")) continue;
    const logged = JSON.parse(rest.slice("batch extracted ".length)) as { session: string; events: number; memories: number };
    const task = taskOf.get(logged.session);
    if (task) {
      const ofSession = perSession.get(logged.session) ?? [];
      perSession.set(logged.session, ofSession);
      const batch: Batch = {
        id: `${task}#${ofSession.length}`, repo, task, n: ofSession.length, events: logged.events, memories: logged.memories, since,
        // The comparisons of a batch are made before its line is logged, and after the line of the batch before it.
        comparisons: comparisons.filter((c) => c.sessionId === logged.session && c.at > since && c.at <= at).map((c) => c.id),
      };
      ofSession.push(batch);
      batches.push(batch);
    }
    since = at;
  }

  for (const [session, logged] of perSession) {
    const rebuilt = await inputsOf(path.join(dir, "replay", `${session}.jsonl`), session, checkout);
    // A batch whose extraction failed has no line in the log, so the two lists can differ in length. Pair them by tool-call count.
    let at = 0;
    for (const batch of logged) {
      while (at < rebuilt.length && rebuilt[at]?.events.length !== batch.events) at++;
      const input = rebuilt[at++];
      if (!input) {
        mismatched++;
        continue;
      }
      inputs.push({ id: batch.id, context: input.context, events: input.events });
    }
  }
  process.stderr.write(`${repo}: ${[...perSession.values()].flat().length} batches\n`);
}

const mapped = new Set(batches.flatMap((b) => b.comparisons));
fs.writeFileSync(BATCHES, JSON.stringify(batches, null, 1) + "\n");
fs.writeFileSync(path.join(collectDir, "batch-inputs.jsonl"), inputs.map((i) => JSON.stringify(i)).join("\n") + "\n");
const withComparisons = batches.filter((b) => b.comparisons.length > 0);
console.log(`${batches.length} batches, ${withComparisons.length} with a comparison, ${mapped.size} comparisons mapped`);
console.log(`extraction inputs rebuilt for ${inputs.length} batches${mismatched ? `, ${mismatched} could not be matched` : ""}`);
process.exit(0);
