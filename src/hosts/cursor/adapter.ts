// Cursor. Hooks are registered in ~/.cursor/hooks.json. Its payloads are its
// own: the session is `conversation_id`, the project is `workspace_roots`, and
// context goes back as `additional_context`, which Cursor accepts when a
// session starts and after a tool call, not before one.
import type { HookReply, HostAdapter, WorkerRequest } from "../../core/host.ts";
import { TOOLS } from "../../mcp/tools.ts";
import type { SessionRef, ToolCall } from "../shared.ts";
import { clean, commandContext, endRequest, fileContext, isRecord, promptRequest, sessionContext, sessionRef, startRequest, stopRequest, text, toolRequest } from "../shared.ts";

export const HOST = "cursor";

// Cursor reports MCP calls as "MCP:<tool>" without the server, so this plugin's own tools are recognised by
// name alone. A tool of the same name on another server goes unrecorded too; that is the cheaper mistake.
const OWN_TOOLS = new Set(TOOLS.map((tool) => `MCP:${tool.name}`));

function session(raw: Record<string, unknown>): SessionRef | null {
  const roots = Array.isArray(raw.workspace_roots) ? raw.workspace_roots : [];
  // Tool hooks carry the directory the call ran in; the rest only the open workspace.
  return sessionRef(HOST, raw.conversation_id ?? raw.session_id, text(raw.cwd) ?? roots.find((root) => typeof root === "string" && root));
}

/** Cursor's reference does not give the argument names of its file tools, so the usual ones are tried. */
function filePathOf(input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;
  return text(input.file_path) ?? text(input.path) ?? text(input.target_file);
}

/** postToolUse sends the result as a JSON string. */
function decoded(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function toolCall(raw: Record<string, unknown>, failed: boolean): ToolCall | null {
  const native = text(raw.tool_name);
  if (!native || OWN_TOOLS.has(native)) return null;
  // A successful write is recorded from afterFileEdit, which carries the lines that changed.
  if (native === "Write" && !failed) return null;
  const toolResponse = failed ? { error: raw.error_message, failure: raw.failure_type } : decoded(raw.tool_output);
  if (native === "Shell" && isRecord(raw.tool_input)) return { toolName: "Bash", toolInput: raw.tool_input, toolResponse, isError: failed };
  const filePath = filePathOf(raw.tool_input);
  const toolInput = filePath && isRecord(raw.tool_input) ? { ...raw.tool_input, file_path: filePath } : raw.tool_input;
  return { toolName: native, toolInput, toolResponse, isError: failed };
}

/** afterFileEdit: { file_path, edits: [{ old_string, new_string }] }. */
function editCall(raw: Record<string, unknown>): ToolCall | null {
  const file_path = text(raw.file_path);
  if (!file_path) return null;
  const edits = (Array.isArray(raw.edits) ? raw.edits : []).filter(isRecord).map((edit) => ({ old_string: text(edit.old_string) ?? "", new_string: text(edit.new_string) ?? "" }));
  if (edits.length === 1) return { toolName: "Edit", toolInput: { file_path, ...edits[0] }, toolResponse: "File updated." };
  return { toolName: "MultiEdit", toolInput: { file_path, edits }, toolResponse: "File updated." };
}

export const cursor: HostAdapter = {
  host: HOST,

  capture(event, raw): WorkerRequest[] {
    if (!isRecord(raw)) return [];
    const ref = session(raw);
    if (!ref) return [];
    const one = (call: ToolCall | null) => (call ? [toolRequest(ref, call)] : []);
    switch (event) {
      case "sessionStart":
        return [startRequest(ref)];
      case "beforeSubmitPrompt": {
        const request = promptRequest(ref, raw.prompt);
        return request ? [request] : [];
      }
      case "postToolUse":
        return one(toolCall(raw, false));
      case "postToolUseFailure":
        return one(toolCall(raw, true));
      case "afterFileEdit":
        return one(editCall(raw));
      // The stop hook does not carry what the agent said, so each message is handed over as it is finished
      // and the worker keeps the latest for the end of the turn.
      case "afterAgentResponse":
        return typeof raw.text === "string" && raw.text.trim() ? [{ path: "/v1/response", body: { ...ref, text: clean(raw.text) } }] : [];
      case "stop":
        return [stopRequest(ref)];
      case "sessionEnd":
        return [endRequest(ref, raw.reason)];
      default:
        return [];
    }
  },

  context(event, raw): WorkerRequest | null {
    if (!isRecord(raw)) return null;
    const ref = session(raw);
    if (!ref) return null;
    if (event === "sessionStart") return sessionContext(ref.cwd);
    if (event !== "postToolUse") return null;
    if (raw.tool_name === "Shell") return commandContext(ref, isRecord(raw.tool_input) ? raw.tool_input.command : undefined);
    if (raw.tool_name !== "Read" && raw.tool_name !== "Write") return null;
    const filePath = filePathOf(raw.tool_input);
    return filePath ? fileContext(ref, filePath) : null;
  },

  output(event: string, reply: HookReply): unknown {
    if (reply.context) return { additional_context: reply.context };
    // Cursor has no field that shows a line to the user at session start, so a notice is dropped.
    return event === "beforeSubmitPrompt" ? { continue: true } : null;
  },
};
