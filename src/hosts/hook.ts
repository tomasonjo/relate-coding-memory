// Hook entry point for every host: node hook.ts <host> <EventName>, payload on stdin.
//
// A hook must never slow down or break the agent, so every failure here is
// swallowed and the process always exits 0. The only thing ever written to
// stdout is the JSON the host's adapter builds: memory context, or what the
// host needs in order to carry on.
import { EXTRACTOR_ENV } from "../config.ts";
import type { HookReply, HostAdapter } from "../core/host.ts";
import { callWorker, WorkerError } from "../worker/client.ts";
import { HOSTS } from "./index.ts";

const CAPTURE_TIMEOUT_MS = 2_500;
const CONTEXT_TIMEOUT_MS = 3_000;

const [hostName = "", event = ""] = process.argv.slice(2);

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function run(adapter: HostAdapter): Promise<HookReply> {
  const payload: unknown = JSON.parse(await readStdin());
  for (const capture of adapter.capture(event, payload)) await callWorker(capture.path, capture.body, CAPTURE_TIMEOUT_MS);

  const context = adapter.context(event, payload);
  if (!context) return {};
  const reply = await callWorker(context.path, context.body, CONTEXT_TIMEOUT_MS);
  return typeof reply.text === "string" && reply.text ? { context: reply.text } : {};
}

async function main(): Promise<void> {
  // Sessions the worker itself starts for extraction must not be captured.
  if (process.env[EXTRACTOR_ENV] === "1") return;
  const adapter = HOSTS[hostName];
  if (!adapter) return;
  let reply: HookReply = {};
  try {
    reply = await run(adapter);
  } catch (err) {
    // Failures are silent by design. With RELATE_MEMORY_DEBUG set they are written to stderr, which hosts show only in their debug output.
    if (process.env.RELATE_MEMORY_DEBUG) process.stderr.write(`relate-coding-memory hook ${hostName} ${event} failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\nHOME=${process.env.HOME ?? ""}\n`);
    // Why memory is not working yet (first-run install, or a failed one). The adapter shows it once, at session start.
    if (err instanceof WorkerError && err.status === 503) reply = { notice: err.message };
  }
  const output = adapter.output(event, reply);
  if (output !== null && output !== undefined) process.stdout.write(JSON.stringify(output));
}

main()
  .catch(() => {})
  .finally(() => process.exit(0));
