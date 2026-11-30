// Code anchors: a few lines of a file, kept with the memories that rest on them.
// They are lines a session wrote into the file, or lines it saw there and
// extraction quoted as the evidence for a statement. A later session compares
// them with the file it has in front of it, and a memory whose lines are gone is
// shown as how the code was, not as something that holds. No I/O here.
import type { QuotedLines } from "./capture.ts";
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

const MAX_QUOTED_LINES = 4;

/** A line quoted from a numbered listing (the Read tool, `cat -n`, `grep -n`) without its number. */
export function unnumbered(line: string): string {
  return line.replace(/^\s*\d+(?:→|\t|[:-])\s*/, "").trim();
}

/**
 * Anchors from the lines extraction quoted as evidence. Model output is untrusted, so a
 * line is kept only when the session's tool calls really showed it for that file:
 * `shown` returns the squashed text of the calls that name a file. Lines too short
 * to prove anything are dropped, and a file with no line left gives no anchor.
 */
export function quotedAnchors(evidence: readonly QuotedLines[], shown: (file: string) => string): CodeAnchor[] {
  const byFile = new Map<string, Map<string, string>>();
  for (const { file, lines } of evidence) {
    const seen = shown(file);
    if (!seen) continue;
    for (const raw of lines.flatMap((line) => line.split("\n"))) {
      const line = unnumbered(raw).slice(0, MAX_LINE_CHARS);
      if (!distinctive(line) || !seen.includes(squash(line))) continue;
      let kept = byFile.get(file);
      if (!kept) byFile.set(file, (kept = new Map()));
      if (kept.size < MAX_QUOTED_LINES) kept.set(squash(line), line);
    }
  }
  return [...byFile].map(([path, kept]) => ({ path, lines: [...kept.values()], read: true }));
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

/**
 * The files of a memory's anchors that no longer hold its lines; empty while the memory still stands.
 *
 * A memory that rests on edits stands until every edited file has lost them. One that
 * rests on quoted lines stands only while all of them are still there: they are the
 * one to three lines the statement depends on, and in the benchmark replays the line
 * that had gone was the one a false statement came from far more often than not.
 */
export function goneFiles(anchors: readonly CodeAnchor[] | undefined, root: string, probe: CodeProbe): string[] {
  if (!anchors || anchors.length === 0) return [];
  const edits = anchors.filter((anchor) => !anchor.read);
  if (edits.length > 0) {
    const gone = edits.filter((anchor) => anchorGone(anchor, probe(root, anchor.path)));
    return gone.length === edits.length ? gone.map((anchor) => anchor.path) : [];
  }
  const files: string[] = [];
  for (const anchor of anchors) {
    const squashed = probe(root, anchor.path);
    // A file that cannot be judged is given the benefit of the doubt.
    if (squashed === null) continue;
    if (squashed === undefined || anchor.lines.some((line) => !squashed.includes(squash(line)))) files.push(anchor.path);
  }
  return files;
}
