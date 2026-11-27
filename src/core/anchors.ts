// Code anchors: a few lines a session wrote into a file, kept with the memories
// that rest on that edit. A later session compares them with the file it has in
// front of it, and a memory whose lines are gone is shown as earlier work, not
// as something that holds. No I/O here.
import type { CodeAnchor } from "./types.ts";

const MAX_LINES_PER_FILE = 8;
const MAX_LINE_CHARS = 200;
// Shorter lines ("return None", "else:") occur all over a file and prove nothing.
const MIN_SQUASHED_CHARS = 16;

/**
 * A line with everything a formatter may change taken out: whitespace, quote
 * style, a trailing comma or semicolon. Two lines that squash alike are the same code.
 */
export function squash(text: string): string {
  return text
    .replace(/\s+/g, "")
    .replace(/['`]/g, '"')
    .replace(/,(?=[)\]}])/g, "")
    .replace(/[;,]+$/, "");
}

function distinctive(line: string): boolean {
  const squashed = squash(line);
  return squashed.length >= MIN_SQUASHED_CHARS && /[A-Za-z_]{3}/.test(squashed);
}

const linesOf = (text: unknown): string[] => (typeof text === "string" ? text.split("\n").map((line) => line.trim()).filter(Boolean) : []);

export interface FileEdit {
  path: string;
  /** Distinctive lines the edit added. */
  added: string[];
  /** Lines the edit took out, squashed. Anchors recorded earlier for these no longer stand. */
  removed: Set<string>;
}

/** What one file-editing tool call wrote, or null for any other call. Paths are returned as the tool gave them. */
export function editOf(toolName: string, input: unknown): FileEdit | null {
  if (input === null || typeof input !== "object") return null;
  const fields = input as Record<string, unknown>;
  const path = typeof fields.file_path === "string" ? fields.file_path : typeof fields.notebook_path === "string" ? fields.notebook_path : undefined;
  if (!path) return null;
  const pairs: { before: string[]; after: string[] }[] = [];
  if (toolName === "Edit") pairs.push({ before: linesOf(fields.old_string), after: linesOf(fields.new_string) });
  else if (toolName === "MultiEdit" && Array.isArray(fields.edits)) {
    for (const edit of fields.edits) {
      if (edit === null || typeof edit !== "object") continue;
      const e = edit as Record<string, unknown>;
      pairs.push({ before: linesOf(e.old_string), after: linesOf(e.new_string) });
    }
  } else if (toolName === "Write") pairs.push({ before: [], after: linesOf(fields.content) });
  else if (toolName === "NotebookEdit") pairs.push({ before: [], after: linesOf(fields.new_source) });
  else return null;

  const added: string[] = [];
  const removed = new Set<string>();
  for (const { before, after } of pairs) {
    const old = new Set(before.map(squash));
    const kept = new Set(after.map(squash));
    for (const line of after) if (!old.has(squash(line)) && distinctive(line)) added.push(line.slice(0, MAX_LINE_CHARS));
    for (const line of old) if (!kept.has(line)) removed.add(line);
  }
  return { path, added, removed };
}

/**
 * The anchors of a file after one more edit: lines the edit removed are dropped,
 * its own are added, and the longest few are kept, since a long line is the least
 * likely to appear in the file by coincidence.
 */
export function mergeAnchors(existing: readonly string[], edit: Pick<FileEdit, "added" | "removed">): string[] {
  const bySquash = new Map<string, string>();
  for (const line of existing) if (!edit.removed.has(squash(line))) bySquash.set(squash(line), line);
  for (const line of edit.added) bySquash.set(squash(line), line);
  return [...bySquash.values()].sort((a, b) => squash(b).length - squash(a).length).slice(0, MAX_LINES_PER_FILE);
}

/**
 * Reads a project file for comparison with anchors: its text squashed, undefined
 * when the file does not exist, null when it cannot be judged (outside the
 * project, too large, unreadable).
 */
export type CodeProbe = (root: string, path: string) => string | undefined | null;

/**
 * True when the lines are no longer in the file. `squashed` is what a CodeProbe
 * returned for it. Fewer than a third found counts as gone: a formatter or a later
 * touch-up changes some lines, a revert or another branch removes them all.
 */
export function anchorGone(anchor: CodeAnchor, squashed: string | undefined | null): boolean {
  if (anchor.lines.length === 0 || squashed === null) return false;
  if (squashed === undefined) return true;
  const found = anchor.lines.filter((line) => squashed.includes(squash(line))).length;
  return found * 3 < anchor.lines.length;
}

/** The anchored files of a memory whose lines are all gone; empty unless every one of them is. */
export function goneFiles(anchors: readonly CodeAnchor[] | undefined, root: string, probe: CodeProbe): string[] {
  if (!anchors || anchors.length === 0) return [];
  const gone = anchors.filter((anchor) => anchorGone(anchor, probe(root, anchor.path)));
  return gone.length === anchors.length ? gone.map((anchor) => anchor.path) : [];
}
