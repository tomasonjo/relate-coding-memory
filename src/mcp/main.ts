// MCP server (stdio) exposing the memory tools, and a skill on how to use them.
// One runs per agent session; all of them are clients of the single worker that
// owns the store.
//
// Built on MCP TypeScript SDK v2, so it speaks the 2026-07-28 revision to clients
// that ask for it and the 2025 revisions to the rest (`serveStdio` picks per
// connection). RELATE_MEMORY_MCP_FEATURES switches the newer features off for
// evaluation: "plain" serves the tools as they were (no titles, hints, load
// hints, server instructions or skill); "tools" serves everything but the skill.
import fs from "node:fs";
import path from "node:path";
import { acceptedContent, fromJsonSchema, inputRequired, McpServer } from "@modelcontextprotocol/server";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { VERSION } from "../config.ts";
import { callWorker } from "../worker/client.ts";
import { projectDirFrom } from "./project-dir.ts";
import { runTool, serverInstructions, TOOLS, type ToolDefinition } from "./tools.ts";

// Lookups answer in milliseconds. remember waits for a model verdict on how the new item relates to
// what is known, which has taken 7 to 13 seconds; a timeout below that makes the agent retry a write that succeeded.
const TOOL_TIMEOUT_MS = 60_000;
const ROOTS_TIMEOUT_MS = 2_000;

const features = process.env.RELATE_MEMORY_MCP_FEATURES ?? "all";
const plain = features === "plain";
const withSkill = features === "all";
// Set by a host whose hooks hand over what applies to a file or a command (the Claude Code plugin).
const hooks = process.env.RELATE_MEMORY_HOOKS === "1";

/** The skills folder: beside this file in the source tree, `../mcp-skills` in the built plugin. */
function skillsDir(): string | undefined {
  return [path.join(import.meta.dirname, "skills"), path.join(import.meta.dirname, "..", "mcp-skills")].find((dir) => fs.existsSync(dir));
}
const skills = withSkill && skillsDir() ? await loadSkills(skillsDir()!) : undefined;

const confirmation = { type: "object" as const, properties: { confirm: { type: "boolean" as const, title: "Retract it" } }, required: ["confirm"] };

function build(): McpServer {
  const server = new McpServer({ name: "relate-coding-memory", version: VERSION }, { capabilities: { tools: {} }, ...(plain ? {} : { instructions: serverInstructions(hooks) }) });
  let projectDir: string | undefined;

  /**
   * The directory whose project the tools read. Claude Code states it in CLAUDE_PROJECT_DIR. Other hosts may
   * only say it through roots, which a 2025-era connection can still be asked for; on a 2026-07-28 connection
   * roots are deprecated and the server's own directory is used.
   */
  const resolveProjectDir = async (): Promise<string> => {
    if (projectDir !== undefined) return projectDir;
    let roots: string[] = [];
    const stated = process.env.RELATE_MEMORY_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR;
    if (!stated && server.server.getClientCapabilities()?.roots) {
      try {
        roots = (await server.server.listRoots(undefined, { timeout: ROOTS_TIMEOUT_MS })).roots.map((root) => root.uri);
      } catch {
        // Not answered, or not available on this protocol revision.
      }
    }
    return (projectDir = projectDirFrom(process.env, roots, process.cwd()));
  };

  const call = (tool: ToolDefinition, args: Record<string, unknown>) =>
    resolveProjectDir().then((cwd) => runTool(tool.name, args, cwd, (route, body) => callWorker(route, body, TOOL_TIMEOUT_MS)));

  for (const tool of TOOLS) {
    const config = plain
      ? { description: tool.description, inputSchema: fromJsonSchema(tool.inputSchema) }
      : {
          title: tool.title,
          description: tool.description,
          inputSchema: fromJsonSchema(tool.inputSchema),
          annotations: { readOnlyHint: tool.readOnly, destructiveHint: false, idempotentHint: tool.readOnly, openWorldHint: false },
          ...(tool.alwaysLoad ? { _meta: { "anthropic/alwaysLoad": true } } : {}),
        };
    server.registerTool(tool.name, config, async (args: unknown, ctx) => {
      const input = (args ?? {}) as Record<string, unknown>;
      // Retracting hides knowledge from every later session, so the user confirms it where the client can ask.
      if (tool.name === "retract" && !plain) {
        const responses = ctx.mcpReq.inputResponses;
        if (!responses?.confirm) {
          return inputRequired({
            inputRequests: {
              confirm: inputRequired.elicit({
                message: `Retract memory #${String(input.id)}? It will no longer be shown as current. Reason given: ${String(input.reason ?? "")}`,
                requestedSchema: confirmation,
              }),
            },
          });
        }
        if (acceptedContent<{ confirm?: boolean }>(responses, "confirm")?.confirm !== true) {
          return { content: [{ type: "text", text: `Not retracted: the user did not confirm. #${String(input.id)} is unchanged.` }] };
        }
      }
      const result = await call(tool, input);
      return { content: [{ type: "text", text: result.text }], isError: result.isError };
    });
  }
  skills?.attach(server);
  return server;
}

serveStdio(build);
