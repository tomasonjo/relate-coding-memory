// The memory tools offered to the agent. Each one is a thin call to the worker,
// which owns the store and returns text written for the agent to read.

export interface ToolDefinition {
  name: string;
  /** Human-readable name the client may show instead of `name`. */
  title: string;
  description: string;
  /** Reads memory only. Sent as the readOnlyHint annotation, which lets a client run such calls side by side. */
  readOnly: boolean;
  /**
   * Loaded with the session instead of waiting behind the client's tool search
   * (Claude Code's `anthropic/alwaysLoad`). Only the tools an agent should reach
   * for unprompted: everything else is found by search when it is needed.
   */
  alwaysLoad?: boolean;
  inputSchema: { type: "object"; properties: Record<string, object>; required?: string[]; additionalProperties: false };
  /** Worker route that serves the tool. */
  route: string;
  /** Whether the worker needs the working directory to pick the project. */
  needsCwd: boolean;
}

const id = { type: "integer", description: "Memory id, the number after # in other results." };

export const TOOLS: ToolDefinition[] = [
  {
    name: "search",
    title: "Search project memory",
    readOnly: true,
    alwaysLoad: true,
    description:
      "Search this project's memory from earlier sessions: decisions, conventions, gotchas, facts about the system, and past work. Returns a short list with ids and the reason each result matched. Superseded knowledge is labelled and its current version is listed above it. Use before re-investigating something that may already be known.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to look for, in natural language or exact names." },
        limit: { type: "integer", description: "Maximum results, default 10." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    route: "/v1/search",
    needsCwd: true,
  },
  {
    name: "get",
    title: "Read memories by id",
    readOnly: true,
    description: "Full detail (narrative, facts, rationale) for memories by id. Use after search to read the ones that matter.",
    inputSchema: { type: "object", properties: { ids: { type: "array", items: { type: "integer" }, description: "Up to 20 memory ids." } }, required: ["ids"], additionalProperties: false },
    route: "/v1/get",
    needsCwd: false,
  },
  {
    name: "decisions",
    title: "What currently holds",
    readOnly: true,
    alwaysLoad: true,
    description:
      "What currently holds: active decisions, conventions, gotchas and facts. With `file`, only those that apply to that file. Without it, everything current for the project. Superseded and retracted knowledge is left out.",
    inputSchema: { type: "object", properties: { file: { type: "string", description: "Optional file path, absolute or relative to the project root." } }, additionalProperties: false },
    route: "/v1/decisions",
    needsCwd: true,
  },
  {
    name: "why",
    title: "Why a memory holds",
    readOnly: true,
    description: "The reasoning behind a memory: its rationale, the user request it came from, the code it applies to, and the memories that support, contradict or implement it.",
    inputSchema: { type: "object", properties: { id }, required: ["id"], additionalProperties: false },
    route: "/v1/why",
    needsCwd: false,
  },
  {
    name: "history",
    title: "Versions of a piece of knowledge",
    readOnly: true,
    description: "How a piece of knowledge changed over time: the chain of versions that replaced one another, oldest to newest, with the reason for each replacement.",
    inputSchema: { type: "object", properties: { id }, required: ["id"], additionalProperties: false },
    route: "/v1/history",
    needsCwd: false,
  },
  {
    name: "timeline",
    title: "Memories around another",
    readOnly: true,
    description: "What was recorded just before and after a memory in this project, in order. Use to reconstruct the context around a past change.",
    inputSchema: {
      type: "object",
      properties: { id, before: { type: "integer", description: "How many earlier memories, default 5." }, after: { type: "integer", description: "How many later memories, default 5." } },
      required: ["id"],
      additionalProperties: false,
    },
    route: "/v1/timeline",
    needsCwd: false,
  },
  {
    name: "remember",
    title: "Remember something",
    readOnly: false,
    description:
      "Record something that should hold in future sessions, when the user asks to remember it or states a lasting rule. Memories from normal work are captured automatically; use this only for an explicit request. A repeat of something already known strengthens the existing memory instead of adding a copy.",
    inputSchema: {
      type: "object",
      properties: {
        statement: { type: "string", description: "One sentence stating what holds." },
        kind: { type: "string", enum: ["decision", "fact", "gotcha", "convention"], description: "Default fact." },
        rationale: { type: "string", description: "Why it holds or was chosen." },
        files: { type: "array", items: { type: "string" }, description: "Files it applies to." },
        supersedes: { type: "integer", description: "Id of existing knowledge this replaces, when the user is changing an earlier decision or rule." },
      },
      required: ["statement"],
      additionalProperties: false,
    },
    route: "/v1/remember",
    needsCwd: true,
  },
  {
    name: "retract",
    title: "Retract a memory",
    readOnly: false,
    description: "Mark a piece of knowledge as wrong so it is no longer presented as current. Use when the code or the user shows a recorded memory is false. It stays in history with the reason.",
    inputSchema: { type: "object", properties: { id, reason: { type: "string", description: "Why it is wrong." } }, required: ["id", "reason"], additionalProperties: false },
    route: "/v1/retract",
    needsCwd: false,
  },
];

/**
 * Sent once with the server, before any tool is loaded: Claude Code uses it to
 * decide when to look for the memory tools. The point comes first, since a
 * client may cut it short.
 */
export const SERVER_INSTRUCTIONS =
  "Memory of this project from earlier sessions: decisions, conventions, gotchas, facts and past work, each with an id like #12. " +
  "Before re-investigating how something works or why it was done, search memory. Before changing a file, `decisions` with `file` lists what applies to it. " +
  "Memory can be out of date: items marked DISPUTED or NOT IN THE CODE NOW must be checked against the code. `why` and `history` give the reasoning and the earlier versions of a decision.";

export type WorkerCall = (route: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** Runs one tool. Errors come back as text so the agent can read and react to them. */
export async function runTool(name: string, args: Record<string, unknown>, cwd: string, call: WorkerCall): Promise<{ text: string; isError: boolean }> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { text: `Unknown tool "${name}".`, isError: true };
  try {
    const reply = await call(tool.route, tool.needsCwd ? { ...args, cwd } : args);
    return { text: typeof reply.text === "string" ? reply.text : JSON.stringify(reply), isError: false };
  } catch (err) {
    return { text: err instanceof Error ? err.message : String(err), isError: true };
  }
}
