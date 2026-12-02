// Which commands and which errors a piece of knowledge is about, worked out from what a session
// really ran and what really failed. Extraction is asked to say this too, but nothing depends on
// it saying so: the names below are what the hooks later look knowledge up by.
import { commandNames, commandWords, isPlumbing, squashError } from "./keys.ts";
import { looksSecret } from "./privacy.ts";

const MAX_COMMANDS_PER_ITEM = 4;
const MAX_ERROR_LINES = 80;
const MAX_ERROR_LINE_CHARS = 300;
const MAX_ERROR_NAME_CHARS = 120;
// An error is recognised later by these words occurring in a failure's message, so they have to be
// enough to tell it from any other failure.
const MIN_ERROR_NAME_TOKENS = 2;
const MIN_ERROR_NAME_CHARS = 12;

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The commands, among those a batch ran, that a text talks about: every name of two words or more
 * that occurs in it ("pnpm test", "docker compose up"), and a program's bare name only when that is
 * all the command was ("pytest"). `ran` holds the command lines as the session typed them.
 */
export function commandsNamedIn(text: string, ran: readonly string[]): string[] {
  const lower = text.toLowerCase();
  const out = new Set<string>();
  const occurs = (name: string): boolean => new RegExp(`(^|[^a-z0-9_-])${escapeRegExp(name)}($|[^a-z0-9_-])`).test(lower);
  for (const line of ran) {
    // Names come shortest first; a new program starts a new group.
    const groups: string[][] = [];
    for (const name of commandNames(line)) {
      if (!name.includes(" ")) groups.push([name]);
      else groups.at(-1)?.push(name);
    }
    for (const group of groups) {
      const longer = group.slice(1);
      if (longer.length === 0) {
        const bare = group[0] as string;
        if (bare.length >= 3 && occurs(bare)) out.add(bare);
      } else for (const name of longer) if (occurs(name)) out.add(name);
    }
  }
  return [...out].slice(0, MAX_COMMANDS_PER_ITEM);
}

/** A word of an error message as it is compared: lower case, without the punctuation around it. */
const bare = (token: string): string => token.toLowerCase().replace(/^[\s'"`,.;:()[\]]+|[\s'"`,.;:()[\]]+$/g, "");
// What makes a run of words an error's own: a number, a code in capitals, an identifier, something quoted, or a "name:" in front.
const DISTINCTIVE = /\d|[A-Z]{3,}|_|["'`]|[A-Za-z]:$/;

/**
 * The part of an error message that a text quotes: the longest run of words the text shares with
 * one line of what a failed call printed. Undefined when the text quotes none of it, or only words
 * any failure could hold ("does not exist"). Paths are never part of it, since they change from run
 * to run, and a line that looks like a secret is never used.
 */
export function errorNamedIn(text: string, failures: readonly string[]): string | undefined {
  const said = text.split(/\s+/).map(bare).filter(Boolean);
  if (said.length === 0) return undefined;
  let best: string[] = [];
  const lines = failures.flatMap((failure) => failure.split("\n")).map((line) => line.trim()).filter(Boolean).slice(0, MAX_ERROR_LINES);
  for (const line of lines) {
    if (looksSecret(line)) continue;
    const raw = line.slice(0, MAX_ERROR_LINE_CHARS).split(/\s+/).filter(Boolean);
    const words = raw.map(bare);
    // Longest common run of words, by the classic table: run[i][j] is the length of the run ending at said[i - 1] and words[j - 1].
    let previous = new Array<number>(words.length + 1).fill(0);
    for (let i = 1; i <= said.length; i++) {
      const current = new Array<number>(words.length + 1).fill(0);
      for (let j = 1; j <= words.length; j++) {
        const word = words[j - 1] as string;
        // A path, or a word that is only punctuation, ends a run.
        if (!word || word.includes("/") || word !== said[i - 1]) continue;
        current[j] = (previous[j - 1] as number) + 1;
        const length = current[j] as number;
        const run = raw.slice(j - length, j);
        if (length > best.length || (length === best.length && run.join(" ").length > best.join(" ").length)) best = run;
      }
      previous = current;
    }
  }
  const name = best.join(" ").replace(/^[\s,.;:]+|[\s,.;:]+$/g, "").slice(0, MAX_ERROR_NAME_CHARS);
  if (best.length < MIN_ERROR_NAME_TOKENS || name.length < MIN_ERROR_NAME_CHARS || !best.some((token) => DISTINCTIVE.test(token))) return undefined;
  return name;
}

/** Whether an error name that someone else gave (the model) is words a call of the batch printed. */
export function errorWasPrinted(name: string, outputs: readonly string[]): boolean {
  const wanted = squashError(name);
  return wanted.length >= 8 && outputs.some((output) => squashError(output).includes(wanted));
}

// A word that picks what a program does ("up", "test:unit"), as against a flag or a file handed to it.
const isSubcommand = (word: string | undefined): boolean => word !== undefined && /^[a-z0-9][a-z0-9:_-]*$/.test(word);

/**
 * Whether a shell line runs the command a procedure's statement gives. The line's program and the
 * word after it have to stand in the statement, and where both go on to name a subcommand it has to
 * be the same one: "npm run build" is not the "npm run test:unit" of a statement. Flags and files
 * may differ, so "npm test -- test/cart.test.js" runs the procedure "Run the tests with: npm test".
 * Mentioning a command is not giving it: this reads the statement only, not the reasons around it.
 */
export function runsCommandOf(statement: string, line: string): boolean {
  const text = statement.toLowerCase();
  /** The word that follows `head` in the statement, or undefined when the statement does not hold it. Empty when nothing follows. */
  const after = (head: string): string | undefined => {
    const found = new RegExp(`(^|[^a-z0-9_-])${escapeRegExp(head)}(?=$|[^a-z0-9_:-])`).exec(text);
    return found ? (text.slice(found.index + found[0].length).trim().split(/\s+/)[0] ?? "").replace(/[`'".,;:)]+$/, "") : undefined;
  };
  for (const words of commandWords(line)) {
    const [program, second, third] = words as [string, string | undefined, string | undefined];
    if (isPlumbing(program)) continue;
    if (second === undefined) {
      if (after(program) !== undefined) return true;
      continue;
    }
    const next = after(`${program} ${second}`);
    if (next !== undefined) {
      // Both go on to name a subcommand, and not the same one.
      if (isSubcommand(second) && isSubcommand(third) && isSubcommand(next) && third !== next) continue;
      return true;
    }
    // A file or folder handed to a program the statement gives bare: "pytest tests/unit" runs "Run the tests with pytest."
    if (!isSubcommand(second) && !second.startsWith("-") && after(program) === "") return true;
  }
  return false;
}
