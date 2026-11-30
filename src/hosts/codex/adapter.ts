// Codex CLI. Its hooks follow Claude Code's: the same event names, the same
// payload fields and the same reply format. What differs is the tools: the
// shell is `Bash`, and every file edit is one `apply_patch` call that can touch
// several files.
import path from "node:path";
import type { HostAdapter, WorkerRequest } from "../../core/host.ts";
import type { SessionRef, ToolCall } from "../shared.ts";
import { commandContext, endRequest, hookSpecificOutput, isRecord, MCP_SERVER, promptRequest, sessionContext, sessionRef, startRequest, stopRequest, toolRequest } from "../shared.ts";

export const HOST = "codex";

// Calls that carry no memory value: the plan list, and this plugin's own tools.
const IGNORED_TOOLS = new Set(["update_plan"]);
const OWN_TOOLS = `mcp__${MCP_SERVER}__`;

export interface PatchedFile {
  /** As the patch names it: usually relative to the session's working directory. */
  path: string;
  kind: "add" | "update" | "delete";
  movedTo?: string;
  /** For an added file, one hunk with nothing before. */
  hunks: { before: string; after: string }[];
}

/**
 * Reads the patch format Codex's apply_patch takes:
 *
 *   *** Begin Patch
 *   *** Update File: src/a.ts
 *   @@ function total()
 *   -  return 1;
 *   +  return 2;
 *   *** Add File: src/b.ts
 *   +export {};
 *   *** Delete File: src/c.ts
 *   *** End Patch
 *
 * Lines it does not recognise are skipped; a text with no file header gives an empty list.
 */
export function parsePatch(patch: string): PatchedFile[] {
  const files: PatchedFile[] = [];
  let file: PatchedFile | undefined;
  let before: string[] = [];
  let after: string[] = [];
  const closeHunk = () => {
    if (file && (before.length > 0 || after.length > 0)) file.hunks.push({ before: before.join("\n"), after: after.join("\n") });
    before = [];
    after = [];
  };
  for (const line of patch.split(/\r?\n/)) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (header) {
      closeHunk();
      file = { path: header[2]!.trim(), kind: header[1]!.toLowerCase() as PatchedFile["kind"], hunks: [] };
      files.push(file);
      continue;
    }
    if (!file) continue;
    const move = /^\*\*\* Move to: (.+)$/.exec(line);
    if (move) file.movedTo = move[1]!.trim();
    else if (line.startsWith("***")) closeHunk();
    else if (line.startsWith("@@")) closeHunk();
    else if (line.startsWith("+")) after.push(line.slice(1));
    else if (line.startsWith("-")) before.push(line.slice(1));
    else if (line.startsWith(" ")) {
      before.push(line.slice(1));
      after.push(line.slice(1));
    }
  }
  closeHunk();
  return files;
}

/** The patch text of an apply_patch call, whether the command arrived as one string or as an argument list. */
function patchText(input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;
  const command = input.command;
  if (typeof command === "string") return command;
  if (Array.isArray(command)) return command.find((part): part is string => typeof part === "string" && part.includes("*** Begin Patch"));
  return undefined;
}

/** A shell command as one string. Older builds send the argument list, e.g. ["bash", "-lc", "npm test"]. */
function shellCommand(input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;
  const command = input.command;
  if (typeof command === "string") return command;
  if (!Array.isArray(command) || !command.every((part): part is string => typeof part === "string")) return undefined;
  return command.length === 3 && /^-l?c$/.test(command[1]!) ? command[2] : command.join(" ");
}

/** One apply_patch call as the file-tool calls it amounts to, so each file gets its scope and its code anchors. */
function patchCalls(files: PatchedFile[], cwd: string, response: unknown): ToolCall[] {
  return files.map((file) => {
    const file_path = path.resolve(cwd, file.path);
    const moved = file.movedTo ? { moved_to: path.resolve(cwd, file.movedTo) } : {};
    if (file.kind === "delete") return { toolName: "Delete", toolInput: { file_path }, toolResponse: response };
    if (file.kind === "add") return { toolName: "Write", toolInput: { file_path, content: file.hunks.map((h) => h.after).join("\n") }, toolResponse: response };
    const edits = file.hunks.map((h) => ({ old_string: h.before, new_string: h.after }));
    if (edits.length === 1) return { toolName: "Edit", toolInput: { file_path, ...edits[0], ...moved }, toolResponse: response };
    return { toolName: "MultiEdit", toolInput: { file_path, edits, ...moved }, toolResponse: response };
  });
}

function toolCalls(session: SessionRef, raw: Record<string, unknown>): ToolCall[] {
  const toolName = raw.tool_name;
  if (typeof toolName !== "string" || !toolName || IGNORED_TOOLS.has(toolName) || toolName.startsWith(OWN_TOOLS)) return [];
  if (toolName === "apply_patch") {
    const files = parsePatch(patchText(raw.tool_input) ?? "");
    if (files.length > 0) return patchCalls(files, session.cwd, raw.tool_response);
  }
  if (toolName === "Bash") {
    const command = shellCommand(raw.tool_input);
    if (command !== undefined) return [{ toolName, toolInput: { ...(raw.tool_input as object), command }, toolResponse: raw.tool_response }];
  }
  return [{ toolName, toolInput: raw.tool_input, toolResponse: raw.tool_response }];
}

export const codex: HostAdapter = {
  host: HOST,

  capture(event, raw): WorkerRequest[] {
    if (!isRecord(raw)) return [];
    const session = sessionRef(HOST, raw.session_id, raw.cwd);
    if (!session) return [];
    switch (event) {
      case "SessionStart":
        return [startRequest(session, raw.source)];
      case "UserPromptSubmit": {
        const request = promptRequest(session, raw.prompt);
        return request ? [request] : [];
      }
      // Codex has no event for a failed call: a command that exits non-zero arrives here too, with its output.
      case "PostToolUse":
        return toolCalls(session, raw).map((call) => toolRequest(session, call));
      case "Stop":
        return [stopRequest(session, raw.last_assistant_message)];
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
    if (event !== "PreToolUse") return null;
    if (raw.tool_name === "Bash") return commandContext(session, shellCommand(raw.tool_input));
    if (raw.tool_name === "apply_patch") {
      const filePaths = parsePatch(patchText(raw.tool_input) ?? "").map((file) => path.resolve(session.cwd, file.path));
      if (filePaths.length === 0) return null;
      return { path: "/v1/context/files", body: { sessionId: session.sessionId, cwd: session.cwd, filePaths } };
    }
    return null;
  },

  // Plain text on stdout is an error for Codex's Stop hook, so nothing is written unless there is something to say.
  output: hookSpecificOutput,
};
