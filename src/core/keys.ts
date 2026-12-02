import path from "node:path";
import type { EntityRef } from "./types.ts";

/**
 * Canonical form of a file path inside a project: POSIX separators, relative
 * to the project root, no leading "./". Paths outside the root are kept
 * absolute so two different files can never collide.
 */
export function normalizeFilePath(filePath: string, root?: string): string {
  let p = filePath.trim().replaceAll("\\", "/");
  if (root) {
    const r = root.replaceAll("\\", "/").replace(/\/+$/, "");
    if (p === r) return ".";
    if (p.startsWith(r + "/")) p = p.slice(r.length + 1);
  }
  const absolute = p.startsWith("/");
  p = path.posix.normalize(p);
  if (!absolute) p = p.replace(/^(\.\/)+/, "");
  return p;
}

const MAX_COMMAND_PATHS = 20;

/**
 * File paths a shell command appears to name, normalized like any other path.
 * A guess from the text alone: anything with a directory separator or a file
 * extension counts, and callers check the result against files they know.
 */
export function pathsInCommand(command: string, root?: string): string[] {
  const out = new Set<string>();
  for (const token of command.split(/[\s'"`;|&()<>=,:{}$*?]+/)) {
    if (token.length < 3 || token.length > 300 || token.startsWith("-")) continue;
    if (!token.includes("/") && !/[^./]\.[A-Za-z0-9]{1,6}$/.test(token)) continue;
    const normalized = normalizeFilePath(token, root);
    if (normalized && normalized !== ".") out.add(normalized);
    if (out.size >= MAX_COMMAND_PATHS) break;
  }
  return [...out];
}

const MAX_COMMAND_NAMES = 24;
const MAX_COMMAND_SEGMENTS = 8;
// Words in front of a command that are not the command.
const COMMAND_WRAPPERS = new Set(["sudo", "time", "env", "nohup", "exec", "command"]);

/** The commands of a shell line, each as its first words: without assignments and wrappers in front, and up to the first thing quoted, substituted or redirected. */
export function commandWords(command: string): string[][] {
  const out: string[][] = [];
  for (const segment of command.split(/&&|\|\||[;|\n]/).slice(0, MAX_COMMAND_SEGMENTS)) {
    const words = segment.trim().split(/\s+/).filter(Boolean);
    while (words.length > 0 && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0] as string) || COMMAND_WRAPPERS.has(words[0] as string))) words.shift();
    const name: string[] = [];
    for (const word of words.slice(0, 3)) {
      // A redirection or anything quoted or substituted ends the name: what follows is an argument.
      // A flag does not: "node --test" is how that command is known.
      if (/[<>'"`$(){}]/.test(word) || word.length > 80) break;
      name.push(word.toLowerCase());
    }
    if (name.length > 0) out.push(name);
  }
  return out;
}

/**
 * The names a shell command line can be known by: for each command in it, the program and up to two
 * words after it, shortest first ("docker", "docker compose", "docker compose up"). Variable
 * assignments in front are left out, and anything quoted or redirected ends the name. Knowledge about a command is
 * tied to one of these names (an entity of kind `command`), so this is how a command about to run
 * finds what is known about it. Lower case, as entity keys for commands are.
 */
export function commandNames(command: string): string[] {
  const out = new Set<string>();
  for (const words of commandWords(command)) {
    for (let length = 1; length <= words.length; length++) out.add(words.slice(0, length).join(" "));
    if (out.size >= MAX_COMMAND_NAMES) break;
  }
  return [...out].slice(0, MAX_COMMAND_NAMES);
}

// Commands that look around or move things, and are never what a session was trying to get to work.
const PLUMBING = new Set(["cd", "ls", "cat", "echo", "printf", "grep", "rg", "find", "head", "tail", "sed", "awk", "pwd", "export", "source", "which", "test", "true", "false", "mkdir", "rm", "cp", "mv", "touch", "wc", "sort", "uniq", "sleep", "set", "tee", "xargs"]);

/** Whether a command's first word is one that only looks around or moves things. */
export const isPlumbing = (program: string): boolean => PLUMBING.has(program);

/**
 * What a shell line was trying to do, for telling that a failed command and a later one are the
 * same attempt: for each command in it, the program and the word after it ("npm test",
 * "make migrate", "pytest"). Commands that only look around ("cd", "tail") are left out.
 */
export function commandAttempts(command: string): string[] {
  return [...new Set(commandWords(command).filter((words) => !PLUMBING.has(words[0] as string)).map((words) => words.slice(0, 2).join(" ")))];
}

// What a shell prints when the command itself is not there to run, as against running and reporting a failure.
const COULD_NOT_RUN = /\bexit code 12[67]\b|command not found|is not recognized as an internal or external command|missing script|unknown (?:sub)?command|no rule to make target/i;

/**
 * Whether a failed call's output says the command could not be run at all: it is not installed, the
 * script is gone, the target does not exist. A test run that fails, or a program that reports an
 * error of its own, is not this: the command worked. Returns the line that says so.
 */
export function couldNotRun(output: string): string | undefined {
  const lines = output.split("\n").map((line) => line.trim()).filter((line) => COULD_NOT_RUN.test(line));
  // The line that names what is missing says more than the exit code does.
  return (lines.find((line) => !/^exit code \d+$/i.test(line)) ?? lines[0])?.slice(0, 160);
}

/** How an error message is compared: lower case, with every run of white space as one space. */
export const squashError = (text: string): string => text.toLowerCase().replace(/\s+/g, " ").trim();

export function fileKey(project: string, normalizedPath: string): string {
  return `${project}:${normalizedPath}`;
}

/**
 * Deterministic entity key. Two mentions get the same key only when they are
 * certainly the same thing; fuzzy matching is a later, reversible step.
 */
export function entityKey(project: string, ref: EntityRef): string {
  const name = ref.name.trim();
  switch (ref.kind) {
    case "symbol":
      // A symbol name alone is ambiguous across files, so the defining file is part of the key when known.
      return ref.definedIn ? `${project}:symbol:${ref.definedIn}#${name}` : `${project}:symbol:${name}`;
    case "dependency":
    case "module":
    case "command":
      return `${project}:${ref.kind}:${name.toLowerCase()}`;
    case "config":
    case "error":
      return `${project}:${ref.kind}:${name}`;
  }
}
