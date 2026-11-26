// Text the agent reads. Kept compact: every line here costs context in someone's session.
import type { HistoryEntry, KnowledgeMemory, Memory, Provenance, ScopedKnowledge, Summary } from "../core/types.ts";

export interface SearchResult {
  memory: Memory;
  score: number;
  /** Why this result is here, most important reason first. */
  why: string[];
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
};

function statusTag(memory: Memory): string {
  return memory.type === "knowledge" && memory.status !== "active" ? ` (${memory.status.toUpperCase()})` : "";
}

/** One line: what it is, its id, and the sentence worth reading. */
export function memoryLine(memory: Memory, max = 260): string {
  const text = memory.type === "knowledge" ? memory.statement : memory.title;
  return `[${memory.kind} #${memory.id}]${statusTag(memory)} ${oneLine(text, max)}`;
}

export interface SessionContextInput {
  project: string;
  knowledge: KnowledgeMemory[];
  summaries: Summary[];
  events: Memory[];
  /** Hard cap in characters. Claude Code truncates hook context at 10,000. */
  budget: number;
}

const KIND_ORDER: Record<string, number> = { convention: 0, decision: 1, gotcha: 2, fact: 3 };

export function formatSessionContext(input: SessionContextInput): string | null {
  if (input.knowledge.length === 0 && input.summaries.length === 0 && input.events.length === 0) return null;
  const header = [
    `# Memory for project "${input.project}"`,
    "Recorded by relate-memory from earlier sessions. It can be out of date: check the code before relying on it. Use the memory tools (search, decisions, why, history) for detail by #id.",
  ];
  // Conventions first: they apply to every task. Within a kind the store's order (most recently seen) is kept.
  const knowledge = [...input.knowledge].sort((a, b) => (KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9));
  const sections: { title: string; lines: string[] }[] = [
    { title: "## What currently holds", lines: knowledge.map((k) => `- ${memoryLine(k)}`) },
    {
      title: "## Recent sessions",
      lines: input.summaries.map((s) => {
        const next = s.nextSteps ? ` Next: ${oneLine(s.nextSteps, 220)}` : "";
        return `- ${day(s.createdAt)}: ${oneLine(s.request, 160)} Done: ${oneLine(s.completed, 220)}${next}`;
      }),
    },
    { title: "## Recent work", lines: input.events.map((e) => `- ${day(e.createdAt)} ${memoryLine(e, 160)}`) },
  ];
  const render = () => [...header, ...sections.filter((s) => s.lines.length > 0).flatMap((s) => ["", s.title, ...s.lines])].join("\n");
  // Over budget: drop whole lines, least valuable first (old work, then old sessions, then the tail of knowledge).
  let text = render();
  for (const section of [sections[2], sections[1], sections[0]]) {
    while (text.length > input.budget && section.lines.length > 0) {
      section.lines.pop();
      text = render();
    }
  }
  return text.length > input.budget ? text.slice(0, input.budget) : text;
}

export function formatFileContext(path: string, items: ScopedKnowledge[]): string {
  const lines = items.map((item) => {
    const scope = item.via === path ? "" : ` (via ${item.via})`;
    const why = item.knowledge.rationale ? ` Why: ${oneLine(item.knowledge.rationale, 200)}` : "";
    return `- ${memoryLine(item.knowledge)}${scope}${why}`;
  });
  return [`Memory about ${path} (recorded in earlier sessions; verify against the code):`, ...lines].join("\n");
}

export function formatSearchResults(query: string, results: SearchResult[]): string {
  if (results.length === 0) return `No memories found for "${query}".`;
  const lines = results.map((r) => `- ${memoryLine(r.memory)}\n  ${day(r.memory.createdAt)} · ${r.why.join("; ")}`);
  return [`${results.length} memories for "${query}" (use get for full detail, why for evidence):`, ...lines].join("\n");
}

export function formatMemory(memory: Memory): string {
  const lines = [`${memoryLine(memory, 600)}`, `Title: ${memory.title}`, `Recorded: ${day(memory.createdAt)}`];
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
