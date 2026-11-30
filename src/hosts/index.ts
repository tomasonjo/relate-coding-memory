import type { HostAdapter } from "../core/host.ts";
import { claudeCode } from "./claude-code/adapter.ts";
import { codex } from "./codex/adapter.ts";
import { cursor } from "./cursor/adapter.ts";
import { gemini } from "./gemini/adapter.ts";

/** Every host a hook can run for, by the name given on the hook's command line. */
export const HOSTS: Readonly<Record<string, HostAdapter>> = Object.fromEntries([claudeCode, codex, cursor, gemini].map((adapter) => [adapter.host, adapter]));
