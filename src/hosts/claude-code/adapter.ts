import { clipMiddle } from "../../core/clip.ts";
import { pathsInCommand } from "../../core/keys.ts";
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
  if (typeof value === "string") return clipMiddle(value, MAX_STRING_CHARS);
  if (Array.isArray(value)) return value.map(clipDeep);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clipDeep(v)]));
  }
  return value;
}

const clean = (value: unknown): unknown => clipDeep(stripPrivateDeep(value));

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Reduces a Claude Code tool result to what the tool call's input does not already say.
 *
 * An Edit result repeats both strings and carries the whole original file; a
 * Write result repeats the content. Left as they are, those copies use up the
 * space extraction has for the call and push out the part worth reading.
 * Anything not recognised is passed through unchanged.
 */
export function compactToolResponse(toolName: string, response: unknown): unknown {
  if (!isRecord(response)) return response;
  switch (toolName) {
    case "Read": {
      const file = response.file;
      if (!isRecord(file) || typeof file.content !== "string") return response;
      const from = typeof file.startLine === "number" ? file.startLine : 1;
      const count = typeof file.numLines === "number" ? file.numLines : undefined;
      const total = typeof file.totalLines === "number" ? file.totalLines : undefined;
      const partial = count !== undefined && total !== undefined && count < total;
      return partial ? `[lines ${from} to ${from + count - 1} of ${total}]\n${file.content}` : file.content;
    }
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      if (typeof response.filePath !== "string" && typeof response.notebook_path !== "string") return response;
      return response.userModified === true ? "File updated. The user changed the edit before accepting it." : "File updated.";
    case "Write":
      if (typeof response.filePath !== "string") return response;
      return response.type === "create" ? "File created." : "File overwritten.";
    case "Bash": {
      if (typeof response.stdout !== "string") return response;
      const parts = [response.stdout];
      if (typeof response.stderr === "string" && response.stderr.trim()) parts.push(`[stderr]\n${response.stderr}`);
      if (response.interrupted === true) parts.push("[interrupted]");
      return parts.join("\n").trim() || "(no output)";
    }
    default:
      return response;
  }
}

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
          toolResponse: clean(failed ? { error: r.error, interrupted: r.is_interrupt === true } : compactToolResponse(r.tool_name, r.tool_response)),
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
    // Agents often read and edit files through the shell instead of the file tools.
    if (r.tool_name === "Bash") {
      // A command that names no file has nothing to look up; skip the round trip.
      if (typeof input.command !== "string" || pathsInCommand(input.command).length === 0) return null;
      return { hookEventName: "PreToolUse", path: "/v1/context/command", body: { sessionId: r.session_id, cwd: r.cwd, command: input.command.slice(0, 4_000) } };
    }
    const filePath = typeof input.file_path === "string" ? input.file_path : typeof input.notebook_path === "string" ? input.notebook_path : undefined;
    if (!filePath) return null;
    return { hookEventName: "PreToolUse", path: "/v1/context/file", body: { sessionId: r.session_id, cwd: r.cwd, filePath } };
  }
  return null;
}
