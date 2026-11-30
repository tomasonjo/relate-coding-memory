// MCP server (stdio) exposing the memory tools. One runs per agent session;
// all of them are clients of the single worker that owns the store.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { VERSION } from "../config.ts";
import { callWorker } from "../worker/client.ts";
import { projectDirFrom } from "./project-dir.ts";
import { runTool, TOOLS } from "./tools.ts";

// Lookups answer in milliseconds. remember waits for a model verdict on how the new item relates to
// what is known, which has taken 7 to 13 seconds; a timeout below that makes the agent retry a write that succeeded.
const TOOL_TIMEOUT_MS = 60_000;
const ROOTS_TIMEOUT_MS = 2_000;

const server = new Server({ name: "relate-memory", version: VERSION }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
}));

let projectDir: string | undefined;

/** Asked once, at the first tool call: by then the client has said whether it shares its workspace roots. */
async function resolveProjectDir(): Promise<string> {
  if (projectDir !== undefined) return projectDir;
  let roots: string[] = [];
  if (server.getClientCapabilities()?.roots) {
    try {
      roots = (await server.listRoots(undefined, { timeout: ROOTS_TIMEOUT_MS })).roots.map((root) => root.uri);
    } catch {
      // A client that advertises roots and does not answer is treated as one without them.
    }
  }
  return (projectDir = projectDirFrom(process.env, roots, process.cwd()));
}

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const result = await runTool(request.params.name, request.params.arguments ?? {}, await resolveProjectDir(), (route, body) => callWorker(route, body, TOOL_TIMEOUT_MS));
  return { content: [{ type: "text", text: result.text }], isError: result.isError };
});

await server.connect(new StdioServerTransport());
