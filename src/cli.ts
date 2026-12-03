#!/usr/bin/env node
// Command line for the memory store: node src/cli.ts <command>
import { spawnSync } from "node:child_process";
import path from "node:path";
import { loadConfig } from "./config.ts";
import { configureHost, INSTALLABLE_HOSTS, isInstallableHost, prepareRuntime } from "./hosts/install.ts";
import type { Runtime } from "./hosts/install.ts";
import { MCP_SERVER } from "./hosts/shared.ts";
import { callWorker } from "./worker/client.ts";
import { installPaths, missingPackages } from "./worker/runtime.ts";

const USAGE = `relate-coding-memory <command>

  status           what the store holds and where it lives
  project [on|off] whether sessions in this directory's project are recorded, and the switch for it
  export <file>    write the whole memory graph to a JSON-lines file (backup)
  import <file>    load an export into an empty store
  install <host>   set up memory in another agent: ${INSTALLABLE_HOSTS.join(", ")},
                   or "mcp" for the tools alone, to register by hand anywhere else
  uninstall <host> take it out again; the store is kept

Data directory: ${loadConfig().dataDir} (override with RELATE_MEMORY_DATA_DIR)`;

/** What the hosts will run. From a built plugin, also makes sure the worker's native packages are in place. */
function runtimeForHosts(): Runtime {
  const runtime = prepareRuntime(import.meta.dirname, loadConfig().dataDir);
  const scriptsDir = path.dirname(runtime.hook);
  if (runtime.hook.endsWith(".js") && missingPackages(scriptsDir).length > 0) {
    console.log(`Installing the worker's packages into ${path.dirname(scriptsDir)} (once, usually under two minutes)...`);
    spawnSync(process.execPath, [path.join(scriptsDir, "setup.js")], { stdio: "ignore" });
    if (missingPackages(scriptsDir).length > 0) console.log(`They are not in place yet; the first session retries. Details in ${installPaths(scriptsDir).log}`);
  }
  return runtime;
}

function install(host: string): number {
  if (host === "mcp") {
    const runtime = runtimeForHosts();
    console.log("Register this MCP server in the agent's configuration. It gives the agent the memory tools; its sessions are not recorded.\n");
    console.log(JSON.stringify({ mcpServers: { [MCP_SERVER]: { command: runtime.node, args: [runtime.mcp] } } }, null, 2));
    console.log("\nIf the agent starts MCP servers outside the project, set RELATE_MEMORY_PROJECT_DIR to the project directory in the server's env.");
    return 0;
  }
  if (!isInstallableHost(host)) return 2;
  for (const line of configureHost(host, runtimeForHosts())) console.log(line);
  return 0;
}

async function main(): Promise<number> {
  const [command, file] = process.argv.slice(2);
  if (command === "install" && file) {
    const code = install(file);
    if (code !== 0) console.error(`Unknown host "${file}". Known: ${INSTALLABLE_HOSTS.join(", ")}, mcp.`);
    return code;
  }
  if (command === "uninstall" && file) {
    if (!isInstallableHost(file)) {
      console.error(`Unknown host "${file}". Known: ${INSTALLABLE_HOSTS.join(", ")}.`);
      return 2;
    }
    for (const line of configureHost(file, null)) console.log(line);
    return 0;
  }
  // The worker owns the store, so every command goes through it (and starts it if needed).
  if (command === "status") {
    const reply = await callWorker("/v1/status", {}, 10_000);
    console.log(`relate-coding-memory ${String(reply.version)}, schema ${String(reply.schema)}`);
    console.log(`data: ${loadConfig().dataDir}`);
    for (const [key, value] of Object.entries(reply.stats as Record<string, number>)) console.log(`${key.replace(/[A-Z]/g, (c) => ` ${c.toLowerCase()}`)}: ${value}`);
    return 0;
  }
  if (command === "project" && (file === undefined || file === "on" || file === "off")) {
    const reply = await callWorker("/v1/project/memory", { cwd: process.cwd(), ...(file ? { memory: file } : {}) }, 10_000);
    console.log(`Memory for project "${String(reply.project)}" is ${String(reply.memory)}.${reply.memory === "off" ? " Its sessions are not recorded." : ""}`);
    return 0;
  }
  if ((command === "export" || command === "import") && file) {
    const reply = await callWorker(`/v1/${command}`, { path: path.resolve(file) }, 300_000);
    console.log(`${command === "export" ? "Exported" : "Imported"} ${String(reply.nodes)} nodes and ${String(reply.relationships)} relationships${command === "export" ? ` to ${String(reply.path)}` : ""}.`);
    return 0;
  }
  console.error(USAGE);
  return command === undefined || command === "help" || command === "--help" ? 0 : 2;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
