// Text the agent reads. Kept compact: every line here costs context in someone's session.
import type { FileTouch, HistoryEntry, KnowledgeMemory, Memory, Provenance, ScopedKnowledge } from "../core/types.ts";

export interface SearchResult {
  memory: Memory;
  score: number;
  /** Why this result is here, most important reason first. */
  why: string[];
  /** The files it governs, or was learned from when it governs none. */
  files?: string[];
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** One line of at most `max` characters, ended at a sentence where one closes late enough, otherwise at a word. */
const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const sentence = cut.lastIndexOf(". ");
  if (sentence >= max * 0.6) return cut.slice(0, sentence + 1);
  const word = cut.lastIndexOf(" ");
  return `${cut.slice(0, word >= max * 0.6 ? word : max - 1)}…`;
};

function statusTag(memory: Memory): string {
  return memory.status !== "active" ? ` (${memory.status.toUpperCase()})` : "";
}

/** Which knowledge is contradicted by which memories; see MemoryStore.disputes. */
export type Disputes = ReadonlyMap<number, readonly number[]>;

/**
 * Memories that rest on lines which are no longer in the code, with the files those lines were in:
 * edits a session made, or lines it read and quoted. See core/anchors.ts.
 */
export type Gone = ReadonlyMap<number, readonly string[]>;

/** One line: what it is, its id, and the sentence worth reading. Knowledge in doubt says so. */
export function memoryLine(memory: Memory, max = 260, disputes?: Disputes, gone?: Gone): string {
  const by = disputes?.get(memory.id);
  const doubt = by && by.length > 0 ? ` (DISPUTED by ${by.map((id) => `#${id}`).join(", ")}: check before relying on it)` : "";
  const files = gone?.get(memory.id);
  const absent = files && files.length > 0 ? ` (NOT IN THE CODE NOW: the lines this rests on are gone from ${files.join(", ")})` : "";
  const run = memory.lastRun;
  const broken = run && !run.ok ? ` (COULD NOT BE RUN when last tried, ${day(run.at)}${run.error ? `: ${oneLine(run.error, 80)}` : ""}; check it before relying on it)` : "";
  return `[${memory.kind} #${memory.id}]${statusTag(memory)}${doubt}${absent}${broken} ${oneLine(memory.statement, max)}`;
}

// A standing instruction to the agent, not memory, read at the start of every session where its words
// between tool calls are read. Each word costs context. It names what extraction keeps and the agent
// would otherwise leave unsaid: the reason for a choice, a trap and its remedy, what a command needed.
const SAY_WHY = "For relate-coding-memory: when you choose between approaches, run into a trap or a surprise, or get a failing command to work, say why or what fixed it in one short line before moving on.";

/** What a session is told at its start apart from the memory itself. */
export function formatSessionNotes(input: { sayWhy: boolean }): string | null {
  return input.sayWhy ? SAY_WHY : null;
}

export interface SessionContextInput {
  project: string;
  knowledge: KnowledgeMemory[];
  /** Gotchas that are about running a command and nothing else. They are listed with how things are run. */
  pitfalls?: ReadonlySet<number>;
  disputes?: Disputes;
  /** Memories whose lines are no longer in the code. They are listed apart from what holds. */
  gone?: Gone;
  /** Hard cap in characters. Claude Code truncates hook context at 10,000. */
  budget: number;
}

/** Heading of the session-start section for memories whose lines are gone from the code. */
export const NOT_IN_CODE_TITLE = "## Not in the code now";

/** Heading of the session-start section for what it takes to run things in the project. */
export const SETUP_TITLE = "## Running things here";

const KIND_ORDER: Record<string, number> = { convention: 0, decision: 1, gotcha: 2, fact: 3 };
// At session start a decision and a gotcha carry their reason: it is what tells the agent whether the item bears on
// the task, and whether it may be set aside. Shorter than on file access, since every session pays for it.
const SESSION_WHY_CHARS = 160;
const sessionWhy = (k: KnowledgeMemory) => ((k.kind === "decision" || k.kind === "gotcha") && k.rationale ? ` Why: ${oneLine(k.rationale, SESSION_WHY_CHARS)}` : "");

export function formatSessionContext(input: SessionContextInput): string | null {
  if (input.knowledge.length === 0) return null;
  const header = [
    `# Memory for project "${input.project}"`,
    "Recorded by relate-coding-memory from earlier sessions. It can be out of date: check the code before relying on it. Use the memory tools (get, search, why, history) for detail by #id.",
  ];
  const isGone = (memory: Memory) => (input.gone?.get(memory.id)?.length ?? 0) > 0;
  const where = (memory: Memory) => ` — ${(input.gone?.get(memory.id) ?? []).join(", ")}`;
  const line = (k: KnowledgeMemory) => `- ${memoryLine(k, 260, input.disputes)}`;
  const isPitfall = (k: KnowledgeMemory) => input.pitfalls?.has(k.id) ?? false;
  const isSetup = (k: KnowledgeMemory) => k.kind === "environment" || k.kind === "procedure" || isPitfall(k);
  const holds = input.knowledge.filter((k) => !isGone(k));
  // Conventions first: they apply to every task. Within a kind the store's order (most recently seen) is kept.
  const rest = holds.filter((k) => !isSetup(k)).sort((a, b) => (KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9));
  // A line and, apart from it, the reason that follows it, so that the reason can be dropped before the line is.
  const sections: { title: string; intro?: string; lines: { text: string; why: string }[] }[] = [
    { title: "## What currently holds", lines: rest.map((k) => ({ text: line(k), why: sessionWhy(k) })) },
    // What the environment needs comes first, then what goes wrong when a command is run a certain way, then the commands.
    { title: SETUP_TITLE, lines: [...holds.filter((k) => k.kind === "environment"), ...holds.filter(isPitfall), ...holds.filter((k) => k.kind === "procedure")].map((k) => ({ text: line(k), why: "" })) },
    {
      title: NOT_IN_CODE_TITLE,
      intro:
        "The lines these rest on, written or read by earlier sessions, are not in the files named now: reverted, rewritten, or on another branch. They say how the code was, not how it behaves now. If the same problem comes up here they are a starting point, not a verdict (get #id has the detail).",
      lines: input.knowledge.filter(isGone).map((k) => ({ text: `${line(k)}${where(k)}`, why: "" })),
    },
  ];
  const render = () =>
    [...header, ...sections.filter((s) => s.lines.length > 0).flatMap((s) => ["", s.title, ...(s.intro ? [s.intro] : []), ...s.lines.map((l) => l.text + l.why)])].join("\n");
  let text = render();
  // Over budget: reasons go first, from the end of the list, so that no item is lost to another item's reason.
  for (let i = sections[0].lines.length - 1; i >= 0 && text.length > input.budget; i--) {
    if (!sections[0].lines[i].why) continue;
    sections[0].lines[i].why = "";
    text = render();
  }
  // Then whole lines, least valuable first (what is not in the code, then the tail of what holds, then how things are run).
  for (const section of [sections[2], sections[0], sections[1]]) {
    while (text.length > input.budget && section.lines.length > 0) {
      section.lines.pop();
      text = render();
    }
  }
  return text.length > input.budget ? text.slice(0, input.budget) : text;
}

export function formatFileContext(path: string, items: ScopedKnowledge[], disputes?: Disputes, gone?: Gone): string {
  const lines = items.map((item) => {
    const scope = item.via === path ? "" : ` (via ${item.via})`;
    const why = item.knowledge.rationale ? ` Why: ${oneLine(item.knowledge.rationale, 200)}` : "";
    return `- ${memoryLine(item.knowledge, 260, disputes, gone)}${scope}${why}`;
  });
  return [`Memory about ${path} (recorded in earlier sessions; verify against the code):`, ...lines].join("\n");
}

/** Knowledge about commands that are about to run, each item with the command it is tied to. */
export function formatCommandContext(items: ScopedKnowledge[], disputes?: Disputes, gone?: Gone): string {
  const names = [...new Set(items.map((item) => item.via))];
  const lines = items.map((item) => {
    const scope = names.length > 1 ? ` (${item.via})` : "";
    const why = item.knowledge.rationale ? ` Why: ${oneLine(item.knowledge.rationale, 200)}` : "";
    return `- ${memoryLine(item.knowledge, 260, disputes, gone)}${scope}${why}`;
  });
  const about = names.length === 1 ? `\`${names[0]}\`` : "these commands";
  return [`Memory about running ${about} (recorded in earlier sessions; verify before relying on it):`, ...lines].join("\n");
}

/** Knowledge tied to the error a call just failed with, or to the command that failed. */
export function formatFailureContext(items: ScopedKnowledge[], disputes?: Disputes, gone?: Gone): string {
  const lines = items.map((item) => {
    const why = item.knowledge.rationale ? ` Why: ${oneLine(item.knowledge.rationale, 200)}` : "";
    return `- ${memoryLine(item.knowledge, 260, disputes, gone)} (seen with: ${oneLine(item.via, 80)})${why}`;
  });
  return ["Memory about this failure (recorded in earlier sessions; it may be a different cause, so check):", ...lines].join("\n");
}

// A search result names this many of its files; `get` has all of them.
const SEARCH_FILES = 3;

export function formatSearchResults(query: string, results: SearchResult[]): string {
  if (results.length === 0) return `No memories found for "${query}".`;
  const where = (files: string[] | undefined) => (files && files.length > 0 ? ` · files: ${files.slice(0, SEARCH_FILES).join(", ")}${files.length > SEARCH_FILES ? ` and ${files.length - SEARCH_FILES} more` : ""}` : "");
  const lines = results.map((r) => `- ${memoryLine(r.memory)}\n  ${day(r.memory.createdAt)} · ${r.why.join("; ")}${where(r.files)}`);
  return [`${results.length} memories for "${query}" (use get for full detail, why for evidence):`, ...lines].join("\n");
}

export function formatMemory(memory: Memory, files: readonly FileTouch[] = []): string {
  const lines = [`${memoryLine(memory, 600)}`, `Title: ${memory.title}`, `Recorded: ${day(memory.createdAt)}`];
  if (files.length > 0) lines.push(`Files: ${files.map((f) => `${f.path} (${f.mode})`).join(", ")}`);
  if (memory.rationale) lines.push(`Rationale: ${memory.rationale}`);
  lines.push(`Seen ${memory.seenCount} time(s), last ${day(memory.lastSeen)}`);
  if (memory.lastRun) lines.push(memory.lastRun.ok ? `Last run: worked, ${day(memory.lastRun.at)}` : `Last run: could not be run, ${day(memory.lastRun.at)}${memory.lastRun.error ? ` (${memory.lastRun.error})` : ""}`);
  if (memory.narrative) lines.push(`Narrative: ${memory.narrative}`);
  if (memory.facts.length > 0) lines.push("Facts:", ...memory.facts.map((f) => `- ${f}`));
  return lines.join("\n");
}

export function formatProvenance(p: Provenance): string {
  const lines = [formatMemory(p.memory)];
  if (p.prompt) lines.push("", `Came from the user request: "${oneLine(p.prompt.text, 400)}"`);
  if (p.appliesTo.length > 0) lines.push("", `Applies to: ${p.appliesTo.join(", ")}`);
  if (p.files.length > 0) lines.push(`Files: ${p.files.map((f) => `${f.path} (${f.mode})`).join(", ")}`);
  if (p.entities.length > 0) lines.push(`Mentions: ${p.entities.map((e) => `${e.name} (${e.kind})`).join(", ")}`);
  if (p.evidence.length > 0) {
    const label = { SUPPORTED_BY: "Supported by", CONTRADICTS: "Contradicted by", REFINES: "Refines" } as const;
    lines.push("", "Evidence:", ...p.evidence.map((e) => `- ${label[e.type]} ${memoryLine(e.memory, 200)} (confidence ${e.confidence}, ${e.source})`));
  } else {
    lines.push("", "No linked evidence recorded.");
  }
  return lines.join("\n");
}

export function formatHistory(entries: HistoryEntry[]): string {
  const retracted = (entry: HistoryEntry): string => (entry.retractedBecause ? `\n  retracted because: ${entry.retractedBecause}` : "");
  if (entries.length === 1) return `${memoryLine(entries[0].knowledge, 400)}${retracted(entries[0])}\nNo earlier or later versions recorded.`;
  const lines = entries.map((entry) => {
    const because = (entry.supersededBecause ? `\n  replaced because: ${entry.supersededBecause}` : "") + retracted(entry);
    return `- ${day(entry.knowledge.validFrom)} ${memoryLine(entry.knowledge, 400)}${because}`;
  });
  return ["Oldest to newest:", ...lines].join("\n");
}
