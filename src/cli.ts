#!/usr/bin/env node
// Command line for the memory store: node src/cli.ts <command>
import path from "node:path";
import { loadConfig } from "./config.ts";
import { callWorker, WorkerError } from "./worker/client.ts";

const USAGE = `relate-memory <command>

  status           what the store holds and where it lives
  export <file>    write the whole memory graph to a JSON-lines file (backup)
  import <file>    load an export into an empty store

Data directory: ${loadConfig().dataDir} (override with RELATE_MEMORY_DATA_DIR)`;

async function main(): Promise<number> {
  const [command, file] = process.argv.slice(2);
  // The worker owns the store, so every command goes through it (and starts it if needed).
  if (command === "status") {
    const reply = await callWorker("/v1/status", {}, 10_000);
    console.log(`relate-memory ${String(reply.version)}, schema ${String(reply.schema)}`);
    console.log(`data: ${loadConfig().dataDir}`);
    for (const [key, value] of Object.entries(reply.stats as Record<string, number>)) console.log(`${key.replace(/[A-Z]/g, (c) => ` ${c.toLowerCase()}`)}: ${value}`);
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
    console.error(err instanceof WorkerError ? err.message : String(err));
    process.exit(1);
  });
