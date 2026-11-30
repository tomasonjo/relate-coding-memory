// Gemini CLI. Hooks are registered in ~/.gemini/settings.json. The payloads
// follow Claude Code's field names; the events and the tools are named
// differently, and a hook that runs before a tool cannot add context, so file
// context is attached to the tool's result instead (AfterTool).
import type { HostAdapter, WorkerRequest } from "../../core/host.ts";
import type { SessionRef, ToolCall } from "../shared.ts";
import { commandContext, endRequest, fileContext, hookSpecificOutput, isRecord, MCP_SERVER, promptRequest, sessionContext, sessionRef, startRequest, stopRequest, text, toolRequest } from "../shared.ts";

export const HOST = "gemini";

// Gemini CLI names MCP tools mcp_<server>_<tool>.
const OWN_TOOLS = `mcp_${MCP_SERVER}_`;
const IGNORED_TOOLS = new Set(["write_todos", "ask_user", "enter_plan_mode", "exit_plan_mode", "update_topic", "activate_skill", "get_internal_docs"]);

/** Gemini's file and shell tools take the same arguments as Claude Code's (file_path, old_string, new_string, content, command). */
const TOOL_NAMES: Record<string, string> = { read_file: "Read", write_file: "Write", replace: "Edit", run_shell_command: "Bash" };

/** A tool result is { llmContent, returnDisplay, error? }: what the model was given, what the terminal showed, and the failure if any. */
function toolCall(raw: Record<string, unknown>): ToolCall | null {
  const native = text(raw.tool_name);
  if (!native || IGNORED_TOOLS.has(native) || native.startsWith(OWN_TOOLS)) return null;
  const toolName = Object.hasOwn(TOOL_NAMES, native) ? TOOL_NAMES[native]! : native;
  const response = raw.tool_response;
  if (!isRecord(response)) return { toolName, toolInput: raw.tool_input, toolResponse: response };
  if (response.error !== undefined && response.error !== null) return { toolName, toolInput: raw.tool_input, toolResponse: { error: response.error }, isError: true };
  return { toolName, toolInput: raw.tool_input, toolResponse: response.llmContent ?? response.returnDisplay ?? response };
}

function toolContext(session: SessionRef, raw: Record<string, unknown>): WorkerRequest | null {
  const input = isRecord(raw.tool_input) ? raw.tool_input : {};
  if (raw.tool_name === "run_shell_command") return commandContext(session, input.command);
  if (raw.tool_name !== "read_file" && raw.tool_name !== "write_file" && raw.tool_name !== "replace") return null;
  const filePath = text(input.file_path);
  return filePath ? fileContext(session, filePath) : null;
}

export const gemini: HostAdapter = {
  host: HOST,

  capture(event, raw): WorkerRequest[] {
    if (!isRecord(raw)) return [];
    const session = sessionRef(HOST, raw.session_id, raw.cwd);
    if (!session) return [];
    switch (event) {
      case "SessionStart":
        return [startRequest(session, raw.source)];
      case "BeforeAgent": {
        const request = promptRequest(session, raw.prompt);
        return request ? [request] : [];
      }
      case "AfterTool": {
        const call = toolCall(raw);
        return call ? [toolRequest(session, call)] : [];
      }
      // The end of a turn; prompt_response is what the agent said.
      case "AfterAgent":
        return [stopRequest(session, raw.prompt_response)];
      case "SessionEnd":
        return [endRequest(session, raw.reason)];
      default:
        return [];
    }
  },

  context(event, raw): WorkerRequest | null {
    if (!isRecord(raw)) return null;
    const session = sessionRef(HOST, raw.session_id, raw.cwd);
    if (!session) return null;
    if (event === "SessionStart") return sessionContext(session.cwd);
    if (event === "AfterTool") return toolContext(session, raw);
    return null;
  },

  // Gemini CLI reads stdout as JSON and nothing else: any other text there is shown to the user as a message.
  output: hookSpecificOutput,
};
