// Claude Code hook entry point: node hook.ts <EventName>, payload on stdin.
//
// A hook must never slow down or break the agent, so every failure here is
// swallowed and the process always exits 0. The only thing ever written to
// stdout is the JSON that hands memory context to Claude Code.
import { EXTRACTOR_ENV } from "../../config.ts";
import { callWorker, WorkerError } from "../../worker/client.ts";
import { toContextRequest, toWorkerRequest } from "./adapter.ts";

const CAPTURE_TIMEOUT_MS = 2_500;
const CONTEXT_TIMEOUT_MS = 3_000;

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  // Sessions the worker itself starts for extraction must not be captured.
  if (process.env[EXTRACTOR_ENV] === "1") return;
  const event = process.argv[2] ?? "";
  const payload: unknown = JSON.parse(await readStdin());

  const capture = toWorkerRequest(event, payload);
  if (capture) await callWorker(capture.path, capture.body, CAPTURE_TIMEOUT_MS);

  const context = toContextRequest(event, payload);
  if (!context) return;
  const reply = await callWorker(context.path, context.body, CONTEXT_TIMEOUT_MS);
  if (typeof reply.text !== "string" || !reply.text) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: context.hookEventName, additionalContext: reply.text } }));
}

main()
  .catch((err) => {
    // Failures are silent by design. With RELATE_MEMORY_DEBUG set they are written to stderr, which Claude Code shows only in its debug output.
    if (process.env.RELATE_MEMORY_DEBUG) process.stderr.write(`relate-memory hook ${process.argv[2] ?? ""} failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\nHOME=${process.env.HOME ?? ""}\n`);
    // Once per session, say why memory is not working yet (first-run install, or a failed one). Otherwise stay silent.
    if (process.argv[2] === "SessionStart" && err instanceof WorkerError && err.status === 503) {
      process.stdout.write(JSON.stringify({ systemMessage: err.message }));
    }
  })
  .finally(() => process.exit(0));
