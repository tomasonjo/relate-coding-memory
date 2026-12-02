import type { HookReply, HostAdapter, WorkerRequest } from "../../core/host.ts";
import { commandContext, endRequest, failureContext, fileContext, hookSpecificOutput, isRecord, promptRequest, sessionContext, sessionRef, startRequest, stopRequest, text, toolRequest } from "../shared.ts";
import { readAgentText } from "./transcript.ts";

export type { WorkerRequest };

export const HOST = "claude-code";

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
  if (!isRecord(raw)) return null;
  const session = sessionRef(HOST, raw.session_id, raw.cwd);
  if (!session) return null;

  switch (event) {
    case "SessionStart":
      return startRequest(session, raw.source);
    case "UserPromptSubmit":
      return promptRequest(session, raw.prompt);
    case "PostToolUse":
    case "PostToolUseFailure": {
      if (typeof raw.tool_name !== "string" || !raw.tool_name) return null;
      const failed = event === "PostToolUseFailure";
      return toolRequest(session, {
        toolName: raw.tool_name,
        toolInput: raw.tool_input,
        toolResponse: failed ? { error: raw.error, interrupted: raw.is_interrupt === true } : compactToolResponse(raw.tool_name, raw.tool_response),
        isError: failed,
        // Where the worker can read what the agent wrote before this call. A subagent's calls are in a transcript of its own.
        ...(raw.agent_id === undefined ? { callId: text(raw.tool_use_id), transcript: text(raw.transcript_path) } : {}),
      });
    }
    case "Stop":
      return stopRequest(session, raw.last_assistant_message);
    case "SessionEnd":
      return endRequest(session, raw.reason);
    default:
      return null;
  }
}

export interface ContextRequest extends WorkerRequest {
  /** Echoed back to Claude Code in hookSpecificOutput. */
  hookEventName: "SessionStart" | "PreToolUse" | "PostToolUseFailure";
}

/** Hook events that may add context to the session, and the worker call that produces it. */
export function toContextRequest(event: string, raw: unknown): ContextRequest | null {
  if (!isRecord(raw)) return null;
  const session = sessionRef(HOST, raw.session_id, raw.cwd);
  if (!session) return null;
  if (event === "SessionStart") return { hookEventName: "SessionStart", ...sessionContext(session) };
  if (event === "PreToolUse") {
    const input = isRecord(raw.tool_input) ? raw.tool_input : {};
    if (raw.tool_name === "Bash") {
      const request = commandContext(session, input.command);
      return request && { hookEventName: "PreToolUse", ...request };
    }
    const filePath = typeof input.file_path === "string" ? input.file_path : typeof input.notebook_path === "string" ? input.notebook_path : undefined;
    if (!filePath) return null;
    return { hookEventName: "PreToolUse", ...fileContext(session, filePath) };
  }
  // A call failed: memory may know this error, or a pitfall of the command. Not when the user stopped the call.
  if (event === "PostToolUseFailure" && raw.is_interrupt !== true) {
    const input = isRecord(raw.tool_input) ? raw.tool_input : {};
    const request = failureContext(session, { error: raw.error, ...(raw.tool_name === "Bash" ? { command: input.command } : {}) });
    return request && { hookEventName: "PostToolUseFailure", ...request };
  }
  return null;
}

export const claudeCode: HostAdapter = {
  host: HOST,
  capture(event, raw) {
    const request = toWorkerRequest(event, raw);
    return request ? [request] : [];
  },
  context(event, raw) {
    const request = toContextRequest(event, raw);
    return request && { path: request.path, body: request.body };
  },
  output: (event: string, reply: HookReply) => hookSpecificOutput(event, reply),
  agentText: readAgentText,
};
