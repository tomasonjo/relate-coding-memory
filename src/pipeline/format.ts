// Text the agent reads. Kept compact: every line here costs context in someone's session.
import type { FileTouch, HistoryEntry, KnowledgeMemory, Memory, Provenance, ScopedKnowledge, Summary } from "../core/types.ts";

export interface SearchResult {
  memory: Memory;
  score: number;
  /** Why this result is here, most important reason first. */
  why: string[];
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
  return memory.type === "knowledge" && memory.status !== "active" ? ` (${memory.status.toUpperCase()})` : "";
}

/** Which knowledge is contradicted by which memories; see MemoryStore.disputes. */
export type Disputes = ReadonlyMap<number, readonly number[]>;

/**
 * Memories that rest on lines which are no longer in the code, with the files those lines were in:
 * edits a session made, or lines it read and quoted. See core/anchors.ts.
 */
export type Gone = ReadonlyMap<number, readonly string[]>;

/** Work that was not shown working says so wherever it is listed. */
function verifiedTag(memory: Memory): string {
  if (memory.type !== "event") return "";
  return memory.verified === "no" ? " (not verified by a run)" : memory.verified === "failed" ? " (still failing when recorded)" : "";
}

/** One line: what it is, its id, and the sentence worth reading. Knowledge in doubt says so. */
export function memoryLine(memory: Memory, max = 260, disputes?: Disputes, gone?: Gone): string {
  const text = memory.type === "knowledge" ? memory.statement : memory.title;
  const by = disputes?.get(memory.id);
  const doubt = by && by.length > 0 ? ` (DISPUTED by ${by.map((id) => `#${id}`).join(", ")}: check before relying on it)` : "";
  const files = gone?.get(memory.id);
  const absent = files && files.length > 0 ? ` (NOT IN THE CODE NOW: the lines this rests on are gone from ${files.join(", ")})` : "";
  return `[${memory.kind} #${memory.id}]${statusTag(memory)}${doubt}${absent} ${oneLine(text, max)}${verifiedTag(memory)}`;
}

/** What the agent writes, on a line of its own in its first reply, to say a new project should not be recorded. */
export const MEMORY_OFF_MARKER = "relate-memory: off";

/** True when the agent's text carries the marker on a line of its own. Quoting it inside a sentence does not count. */
export function saysMemoryOff(text: string | undefined): boolean {
  return text !== undefined && /^[\s>*_`-]*relate-memory:\s*off[\s*_`.]*$/im.test(text);
}

// The two lines below are instructions to the agent, not memory, and are read in every session
// (the second only in a project nothing has been recorded from). Each word costs context.
const SAY_WHY = "For relate-memory: when you choose between approaches or find something surprising, say why in one short line before acting.";
const NEW_PROJECT = `relate-memory has nothing on this project yet and will record its coding sessions. If this is not a coding project, write \`${MEMORY_OFF_MARKER}\` on a line of its own in your first reply, and nothing will be recorded here.`;

/**
 * What a session is told at its start apart from the memory itself: to say why, where the agent's
 * words are read, and in a project with nothing recorded yet, how to decline being recorded.
 */
export function formatSessionNotes(input: { sayWhy: boolean; newProject: boolean }): string | null {
  const lines = [...(input.newProject ? [NEW_PROJECT] : []), ...(input.sayWhy ? [SAY_WHY] : [])];
  return lines.length > 0 ? lines.join("\n") : null;
}

export interface SessionContextInput {
  project: string;
  knowledge: KnowledgeMemory[];
  summaries: Summary[];
  events: Memory[];
  disputes?: Disputes;
  /** Memories whose lines are no longer in the code. They are listed apart from what holds. */
  gone?: Gone;
  /** Sessions all of whose recorded edits are gone. */
  goneSessions?: ReadonlySet<string>;
  /** Hard cap in characters. Claude Code truncates hook context at 10,000. */
  budget: number;
}

/** Heading of the session-start section for memories whose lines are gone from the code. */
export const NOT_IN_CODE_TITLE = "## Not in the code now";

const KIND_ORDER: Record<string, number> = { convention: 0, decision: 1, gotcha: 2, fact: 3 };

export function formatSessionContext(input: SessionContextInput): string | null {
  if (input.knowledge.length === 0 && input.summaries.length === 0 && input.events.length === 0) return null;
  const header = [
    `# Memory for project "${input.project}"`,
    "Recorded by relate-memory from earlier sessions. It can be out of date: check the code before relying on it. Use the memory tools (get, search, why, history) for detail by #id.",
  ];
  const isGone = (memory: Memory) => (input.gone?.get(memory.id)?.length ?? 0) > 0;
  const where = (memory: Memory) => ` — ${(input.gone?.get(memory.id) ?? []).join(", ")}`;
  // Conventions first: they apply to every task. Within a kind the store's order (most recently seen) is kept.
  const knowledge = [...input.knowledge].sort((a, b) => (KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9));
  const sections: { title: string; intro?: string; lines: string[] }[] = [
    { title: "## What currently holds", lines: knowledge.filter((k) => !isGone(k)).map((k) => `- ${memoryLine(k, 260, input.disputes)}`) },
    {
      title: NOT_IN_CODE_TITLE,
      intro:
        "The lines these rest on, written or read by earlier sessions, are not in the files named now: reverted, rewritten, or on another branch. They say how the code was, not how it behaves now. If the same problem comes up here they are a starting point, not a verdict (get #id has the detail).",
      lines: [
        ...input.events.filter(isGone).map((e) => `- ${day(e.createdAt)} ${memoryLine(e, 160)}${where(e)}`),
        ...knowledge.filter(isGone).map((k) => `- ${memoryLine(k, 260, input.disputes)}${where(k)}`),
      ],
    },
    {
      title: "## Recent sessions",
      // The latest session is the one most likely being continued, so it gets room to finish its sentences.
      lines: input.summaries.map((s, index) => {
        const room = index === 0 ? { request: 240, done: 480, next: 320 } : { request: 160, done: 220, next: 220 };
        const next = s.nextSteps ? ` Next: ${oneLine(s.nextSteps, room.next)}` : "";
        const absent = input.goneSessions?.has(s.sessionId) ? " (Its edits are not in the code now.)" : "";
        return `- ${day(s.createdAt)}: ${oneLine(s.request, room.request)} Done: ${oneLine(s.completed, room.done)}${next}${absent}`;
      }),
    },
    { title: "## Recent work", lines: input.events.filter((e) => !isGone(e)).map((e) => `- ${day(e.createdAt)} ${memoryLine(e, 160)}`) },
  ];
  const render = () =>
    [...header, ...sections.filter((s) => s.lines.length > 0).flatMap((s) => ["", s.title, ...(s.intro ? [s.intro] : []), ...s.lines])].join("\n");
  // Over budget: drop whole lines, least valuable first (old work, then old sessions, then absent work, then the tail of knowledge).
  let text = render();
  for (const section of [sections[3], sections[2], sections[1], sections[0]]) {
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

export function formatSearchResults(query: string, results: SearchResult[]): string {
  if (results.length === 0) return `No memories found for "${query}".`;
  const lines = results.map((r) => `- ${memoryLine(r.memory)}\n  ${day(r.memory.createdAt)} · ${r.why.join("; ")}`);
  return [`${results.length} memories for "${query}" (use get for full detail, why for evidence):`, ...lines].join("\n");
}

export function formatMemory(memory: Memory, files: readonly FileTouch[] = []): string {
  const lines = [`${memoryLine(memory, 600)}`, `Title: ${memory.title}`, `Recorded: ${day(memory.createdAt)}`];
  if (files.length > 0) lines.push(`Files: ${files.map((f) => `${f.path} (${f.mode})`).join(", ")}`);
  if (memory.type === "knowledge") {
    if (memory.rationale) lines.push(`Rationale: ${memory.rationale}`);
    lines.push(`Seen ${memory.seenCount} time(s), last ${day(memory.lastSeen)}`);
  }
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
    const label = { SUPPORTED_BY: "Supported by", CONTRADICTS: "Contradicted by", IMPLEMENTS: "Implemented by", REFINES: "Refines" } as const;
    lines.push("", "Evidence:", ...p.evidence.map((e) => `- ${label[e.type]} ${memoryLine(e.memory, 200)} (confidence ${e.confidence}, ${e.source})`));
  } else if (p.memory.type === "knowledge") {
    lines.push("", "No linked evidence recorded.");
  }
  return lines.join("\n");
}

export function formatHistory(entries: HistoryEntry[]): string {
  if (entries.length === 1) return `${memoryLine(entries[0].knowledge, 400)}\nNo earlier or later versions recorded.`;
  const lines = entries.map((entry) => {
    const because = entry.supersededBecause ? `\n  replaced because: ${entry.supersededBecause}` : "";
    return `- ${day(entry.knowledge.validFrom)} ${memoryLine(entry.knowledge, 400)}${because}`;
  });
  return ["Oldest to newest:", ...lines].join("\n");
}

export function formatTimeline(memories: Memory[], anchorId: number): string {
  return memories.map((m) => `${m.id === anchorId ? ">" : "-"} ${day(m.createdAt)} ${memoryLine(m, 200)}`).join("\n");
}
