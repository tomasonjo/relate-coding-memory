// What every host adapter does the same way: cleaning payloads before they
// leave the hook process, and building the worker requests.
import { clipMiddle } from "../core/clip.ts";
import type { HookReply, WorkerRequest } from "../core/host.ts";
import { stripPrivate, stripPrivateDeep } from "../core/privacy.ts";

/** The name the memory tools are registered under in hosts set up by `relate-coding-memory install`. */
export const MCP_SERVER = "relate-coding-memory";

// Tool payloads can be megabytes (a file read, a build log). The worker only ever
// shows the model a few thousand characters, so the bulk is cut before it is sent.
const MAX_STRING_CHARS = 20_000;

export function clipDeep(value: unknown): unknown {
  if (typeof value === "string") return clipMiddle(value, MAX_STRING_CHARS);
  if (Array.isArray(value)) return value.map(clipDeep);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clipDeep(v)]));
  }
  return value;
}

/** Private text removed, long strings cut. Applied to everything a tool call carries. */
export const clean = (value: unknown): unknown => clipDeep(stripPrivateDeep(value));

export const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** A non-empty string, or undefined. */
export const text = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

/** Present on every request that records something. */
export interface SessionRef {
  sessionId: string;
  cwd: string;
  host: string;
}

export function sessionRef(host: string, sessionId: unknown, cwd: unknown): SessionRef | null {
  const id = text(sessionId);
  const dir = text(cwd);
  return id && dir ? { sessionId: id, cwd: dir, host } : null;
}

export const startRequest = (session: SessionRef, source?: unknown): WorkerRequest => ({ path: "/v1/session/start", body: { ...session, source } });

/** Null for a prompt that is empty or was entirely private: there is nothing to record. */
export function promptRequest(session: SessionRef, prompt: unknown): WorkerRequest | null {
  if (typeof prompt !== "string") return null;
  const stripped = stripPrivate(prompt).trim();
  if (!stripped || stripped === "[private]") return null;
  return { path: "/v1/prompt", body: { ...session, text: clipDeep(stripped) } };
}

export interface ToolCall {
  toolName: string;
  toolInput: unknown;
  toolResponse: unknown;
  isError?: boolean;
  /** The host's id for the call, and the transcript it can be found in, for hosts whose adapter can read one. */
  callId?: string;
  transcript?: string;
}

export const toolRequest = (session: SessionRef, call: ToolCall): WorkerRequest => ({
  path: "/v1/tool",
  body: {
    ...session,
    toolName: call.toolName,
    toolInput: clean(call.toolInput),
    toolResponse: clean(call.toolResponse),
    isError: call.isError === true,
    ...(call.callId && call.transcript ? { callId: call.callId, transcript: call.transcript } : {}),
  },
});

export function stopRequest(session: SessionRef, lastAssistantMessage?: unknown): WorkerRequest {
  const last = typeof lastAssistantMessage === "string" ? clean(lastAssistantMessage) : undefined;
  return { path: "/v1/session/stop", body: { ...session, ...(last ? { lastAssistantMessage: last } : {}) } };
}

export const endRequest = (session: SessionRef, reason?: unknown): WorkerRequest => ({ path: "/v1/session/end", body: { ...session, reason } });

export const sessionContext = (session: SessionRef): WorkerRequest => ({ path: "/v1/context/session", body: { cwd: session.cwd, host: session.host } });

export const fileContext = (session: SessionRef, filePath: string): WorkerRequest => ({
  path: "/v1/context/file",
  body: { sessionId: session.sessionId, cwd: session.cwd, filePath },
});

/**
 * What memory holds about a shell command that is about to run: about the command itself, and about
 * the files it names, since agents often read and edit files through the shell instead of the file tools.
 */
export function commandContext(session: SessionRef, command: unknown): WorkerRequest | null {
  if (typeof command !== "string" || !command.trim()) return null;
  return { path: "/v1/context/command", body: { sessionId: session.sessionId, cwd: session.cwd, command: stripPrivate(command).slice(0, 4_000) } };
}

/** What memory holds about a failure that just happened. Null when there is no error text to look up. */
export function failureContext(session: SessionRef, failure: { error: unknown; command?: unknown }): WorkerRequest | null {
  if (typeof failure.error !== "string" || !failure.error.trim()) return null;
  const command = typeof failure.command === "string" && failure.command.trim() ? stripPrivate(failure.command).slice(0, 4_000) : undefined;
  return { path: "/v1/context/failure", body: { sessionId: session.sessionId, cwd: session.cwd, error: clipMiddle(stripPrivate(failure.error), 4_000), ...(command ? { command } : {}) } };
}

/**
 * The reply format Claude Code defined and Codex and Gemini CLI adopted: context
 * under hookSpecificOutput, a line for the user as systemMessage.
 */
export function hookSpecificOutput(event: string, reply: HookReply): unknown {
  if (reply.context) return { hookSpecificOutput: { hookEventName: event, additionalContext: reply.context } };
  // Said once per session, when it starts, and nowhere else.
  if (reply.notice && event === "SessionStart") return { systemMessage: reply.notice };
  return null;
}
