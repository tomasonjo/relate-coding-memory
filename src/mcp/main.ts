// MCP server (stdio) exposing the memory tools. One runs per agent session;
// all of them are clients of the single worker that owns the store.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { VERSION } from "../config.ts";
import { callWorker } from "../worker/client.ts";
import { runTool, TOOLS } from "./tools.ts";

// Lookups answer in milliseconds. remember waits for a model verdict on how the new item relates to
// what is known, which has taken 7 to 13 seconds; a timeout below that makes the agent retry a write that succeeded.
const TOOL_TIMEOUT_MS = 60_000;
// Claude Code starts the server in the session's project directory.
const cwd = process.env.CLAUDE_PROJECT_DIR || process.cwd();

const server = new Server({ name: "relate-memory", version: VERSION }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const result = await runTool(request.params.name, request.params.arguments ?? {}, cwd, (route, body) => callWorker(route, body, TOOL_TIMEOUT_MS));
  return { content: [{ type: "text", text: result.text }], isError: result.isError };
});

await server.connect(new StdioServerTransport());
