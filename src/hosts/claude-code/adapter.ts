import { stripPrivate, stripPrivateDeep } from "../../core/privacy.ts";

export const HOST = "claude-code";

export interface WorkerRequest {
  path: string;
  body: Record<string, unknown>;
}

// Tool payloads can be megabytes (a file read, a build log). The worker only ever
// shows the model a few thousand characters, so the bulk is cut before it is sent.
const MAX_STRING_CHARS = 20_000;

function clipDeep(value: unknown): unknown {
  if (typeof value === "string") {
    return value.length <= MAX_STRING_CHARS ? value : `${value.slice(0, MAX_STRING_CHARS)} [truncated ${value.length - MAX_STRING_CHARS} chars]`;
  }
  if (Array.isArray(value)) return value.map(clipDeep);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clipDeep(v)]));
  }
  return value;
}

const clean = (value: unknown): unknown => clipDeep(stripPrivateDeep(value));

/**
 * Translates one Claude Code hook payload into a worker request.
 * Returns null for payloads that carry nothing to record.
 */
export function toWorkerRequest(event: string, raw: unknown): WorkerRequest | null {
  if (raw === null || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const sessionId = r.session_id;
  const cwd = r.cwd;
  if (typeof sessionId !== "string" || !sessionId || typeof cwd !== "string" || !cwd) return null;
  const base = { sessionId, cwd, host: HOST };

  switch (event) {
    case "SessionStart":
      return { path: "/v1/session/start", body: { ...base, source: r.source } };
    case "UserPromptSubmit": {
      if (typeof r.prompt !== "string") return null;
      const text = stripPrivate(r.prompt).trim();
      // A prompt that was entirely private leaves nothing to record.
      if (!text || text === "[private]") return null;
      return { path: "/v1/prompt", body: { ...base, text: clipDeep(text) } };
    }
    case "PostToolUse":
    case "PostToolUseFailure": {
      if (typeof r.tool_name !== "string" || !r.tool_name) return null;
      const failed = event === "PostToolUseFailure";
      return {
        path: "/v1/tool",
        body: {
          ...base,
          toolName: r.tool_name,
          toolInput: clean(r.tool_input),
          toolResponse: clean(failed ? { error: r.error, interrupted: r.is_interrupt === true } : r.tool_response),
          isError: failed,
        },
      };
    }
    case "Stop": {
      const last = typeof r.last_assistant_message === "string" ? clean(r.last_assistant_message) : undefined;
      return { path: "/v1/session/stop", body: { ...base, ...(last ? { lastAssistantMessage: last } : {}) } };
    }
    case "SessionEnd":
      return { path: "/v1/session/end", body: { ...base, reason: r.reason } };
    default:
      return null;
  }
}

export interface ContextRequest extends WorkerRequest {
  /** Echoed back to Claude Code in hookSpecificOutput. */
  hookEventName: "SessionStart" | "PreToolUse";
}

/** Hook events that may add context to the session, and the worker call that produces it. */
export function toContextRequest(event: string, raw: unknown): ContextRequest | null {
  if (raw === null || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.session_id !== "string" || !r.session_id || typeof r.cwd !== "string" || !r.cwd) return null;
  if (event === "SessionStart") {
    return { hookEventName: "SessionStart", path: "/v1/context/session", body: { cwd: r.cwd } };
  }
  if (event === "PreToolUse") {
    const input = (r.tool_input ?? {}) as Record<string, unknown>;
    const filePath = typeof input.file_path === "string" ? input.file_path : typeof input.notebook_path === "string" ? input.notebook_path : undefined;
    if (!filePath) return null;
    return { hookEventName: "PreToolUse", path: "/v1/context/file", body: { sessionId: r.session_id, cwd: r.cwd, filePath } };
  }
  return null;
}
