import { fileURLToPath } from "node:url";

/**
 * The directory whose project the memory tools read.
 *
 * Hosts start the MCP server in different places: Claude Code and Codex in the
 * session's directory, others in the home directory or wherever the app was
 * launched. In order: what the host's configuration states, the first
 * workspace root the client reports, and last the directory the server was
 * started in.
 */
export function projectDirFrom(env: NodeJS.ProcessEnv, roots: readonly string[], cwd: string): string {
  // A host that does not expand "${workspaceFolder}" passes the placeholder through as written.
  for (const stated of [env.RELATE_MEMORY_PROJECT_DIR, env.CLAUDE_PROJECT_DIR]) {
    if (stated && !stated.includes("${")) return stated;
  }
  for (const uri of roots) {
    if (!uri.startsWith("file://")) continue;
    try {
      return fileURLToPath(uri);
    } catch {
      // Not a path on this machine; try the next root.
    }
  }
  return cwd;
}
