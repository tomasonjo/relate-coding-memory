// Builds the installable plugin into ./plugin: node scripts/build.mjs
//
// Hooks run on every tool call, so they are bundled to plain JavaScript with no
// dependencies to load. The worker keeps its native dependencies external.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const out = path.join(root, "plugin");
const src = path.join(root, "src/hosts/claude-code");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

// Packages with native code or their own binaries; they are installed, not bundled.
const NATIVE = ["@relate/relate", "@huggingface/transformers", "@anthropic-ai/claude-agent-sdk"];

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, "scripts"), { recursive: true });

const common = {
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  logLevel: "warning",
  // Bundled CommonJS dependencies call require(); ES modules do not have one by default.
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
};
// One hook bundle serves every host: node hook.js <host> <event>.
await build({ ...common, entryPoints: [path.join(root, "src/hosts/hook.ts")], outfile: path.join(out, "scripts/hook.js") });
await build({ ...common, entryPoints: [path.join(root, "src/mcp/main.ts")], outfile: path.join(out, "scripts/mcp.js") });
await build({ ...common, entryPoints: [path.join(root, "src/cli.ts")], outfile: path.join(out, "scripts/cli.js") });
await build({ ...common, entryPoints: [path.join(root, "src/setup.ts")], outfile: path.join(out, "scripts/setup.js") });
await build({ ...common, entryPoints: [path.join(root, "src/worker/main.ts")], outfile: path.join(out, "scripts/worker.js"), external: NATIVE });

// Manifest, hooks and MCP config, pointed at the bundles.
fs.mkdirSync(path.join(out, ".claude-plugin"), { recursive: true });
fs.mkdirSync(path.join(out, "hooks"), { recursive: true });
const manifest = JSON.parse(fs.readFileSync(path.join(src, ".claude-plugin/plugin.json"), "utf8"));
fs.writeFileSync(path.join(out, ".claude-plugin/plugin.json"), JSON.stringify({ ...manifest, version: pkg.version }, null, 2) + "\n");
const hooks = JSON.parse(fs.readFileSync(path.join(src, "hooks/hooks.json"), "utf8").replaceAll('${CLAUDE_PLUGIN_ROOT}/../hook.ts', '${CLAUDE_PLUGIN_ROOT}/scripts/hook.js'));
// Installs the native packages into the plugin folder when they are missing.
hooks.hooks = { Setup: [{ matcher: "*", hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/setup.js"', timeout: 300 }] }], ...hooks.hooks };
fs.writeFileSync(path.join(out, "hooks/hooks.json"), JSON.stringify(hooks, null, 2) + "\n");
fs.writeFileSync(path.join(out, ".mcp.json"), JSON.stringify({ mcpServers: { memory: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/mcp.js"], env: { RELATE_MEMORY_HOOKS: "1" } } } }, null, 2) + "\n");
// Skills the MCP server serves over MCP (read at its start from ../mcp-skills). Not "skills/", which Claude Code
// would also load as the plugin's own skills: these reach every MCP client, plugin or not.
fs.cpSync(path.join(root, "src/mcp/skills"), path.join(out, "mcp-skills"), { recursive: true });

// The worker's native dependencies, pinned to the exact versions installed and tested in this repo.
const installedVersion = (name) => JSON.parse(fs.readFileSync(path.join(root, "node_modules", name, "package.json"), "utf8")).version;
const dependencies = Object.fromEntries(NATIVE.map((name) => [name, installedVersion(name)]));
fs.writeFileSync(
  path.join(out, "package.json"),
  JSON.stringify({ name: "relate-coding-memory-plugin", version: pkg.version, private: true, type: "module", license: pkg.license, engines: pkg.engines, dependencies }, null, 2) + "\n",
);
if (fs.existsSync(path.join(root, "README.md"))) fs.copyFileSync(path.join(root, "README.md"), path.join(out, "README.md"));
// A lockfile makes installs reproducible, and lets Claude Code install the packages itself where it supports that.
execFileSync("npm", ["install", "--package-lock-only", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: out, stdio: "inherit" });


for (const file of fs.readdirSync(path.join(out, "scripts"))) {
  console.log(`${file.padEnd(12)} ${(fs.statSync(path.join(out, "scripts", file)).size / 1024).toFixed(0)} KB`);
}
