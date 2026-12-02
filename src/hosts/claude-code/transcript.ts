import fs from "node:fs/promises";
import { clipMiddle } from "../../core/clip.ts";
import type { AgentText } from "../../core/host.ts";
import { stripPrivate } from "../../core/privacy.ts";
import { isRecord } from "../shared.ts";

// A session's transcript is a JSON-lines file Claude Code appends to. Its format is internal and
// changes between versions, so everything here reads defensively: a line that is not understood
// is skipped, and a call whose text cannot be found simply has none.

// The most that is read in one go. After a worker restart the offset is lost and the file may be
// large; only its end matters then.
const MAX_READ_BYTES = 32 * 1024 * 1024;
// A line this long is a tool result or a copy of a request, never the agent's own words. It is not
// parsed, and it ends the text gathered so far, as a tool result does.
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_TEXT_CHARS = 8_000;
const NEWLINE = 0x0a;

/**
 * What the agent wrote before each of its tool calls, from byte `from` of the transcript to its end:
 * its text to the user and, where the transcript holds it, its thinking. Keyed by the id of the
 * tool call, which the PostToolUse hook also reports.
 *
 * Text belongs to the first tool call that follows it. Calls made side by side share one stretch of
 * text, so the later ones have none. Subagent lines are skipped: their calls are not this session's.
 * `order` lists every call, so the worker can tell a call no hook reported from one still to come.
 *
 * The returned offset is where the next read should start. It stops before text that no tool call
 * has followed yet, so that text is read again once the call is written.
 */
export async function readAgentText(transcriptPath: string, from: number): Promise<AgentText> {
  const byCall = new Map<string, string>();
  const order: (string | null)[] = [];
  const file = await fs.open(transcriptPath, "r");
  let data: Buffer;
  let base: number;
  try {
    const { size } = await file.stat();
    // A file shorter than the offset was replaced; start over.
    let start = from > size ? 0 : from;
    let partial = false;
    if (size - start > MAX_READ_BYTES) {
      start = size - MAX_READ_BYTES;
      partial = true;
    }
    data = Buffer.alloc(size - start);
    const { bytesRead } = await file.read(data, 0, data.length, start);
    data = data.subarray(0, bytesRead);
    base = start;
    // Reading from the middle of the file lands inside a line; drop it.
    if (partial) {
      const firstBreak = data.indexOf(NEWLINE);
      if (firstBreak === -1) return { byCall, order, offset: start + bytesRead };
      data = data.subarray(firstBreak + 1);
      base = start + firstBreak + 1;
    }
  } finally {
    await file.close();
  }

  let pending: string[] = [];
  let pendingStart: number | undefined;
  const drop = (): void => {
    pending = [];
    pendingStart = undefined;
  };
  let pos = 0;
  for (;;) {
    const end = data.indexOf(NEWLINE, pos);
    // A last line without its line break is still being written.
    if (end === -1) break;
    const lineStart = pos;
    pos = end + 1;
    if (end - lineStart > MAX_LINE_BYTES) {
      drop();
      continue;
    }
    let row: unknown;
    try {
      row = JSON.parse(data.toString("utf8", lineStart, end));
    } catch {
      continue;
    }
    if (!isRecord(row) || row.isSidechain === true) continue;
    // The user's turn, or a tool result: what the agent wrote before it has been used.
    if (row.type === "user") {
      drop();
      // Anything but a tool result is the user speaking, which ends the turn before it.
      const content = isRecord(row.message) ? row.message.content : undefined;
      if (!Array.isArray(content) || !content.some((block) => isRecord(block) && block.type === "tool_result")) order.push(null);
      continue;
    }
    if (row.type !== "assistant" || !isRecord(row.message) || !Array.isArray(row.message.content)) continue;
    for (const block of row.message.content) {
      if (!isRecord(block)) continue;
      const said = block.type === "text" ? block.text : block.type === "thinking" ? block.thinking : undefined;
      if (typeof said === "string" && said.trim()) {
        pendingStart ??= base + lineStart;
        pending.push(said.trim());
      } else if (block.type === "tool_use") {
        if (typeof block.id === "string" && block.id) {
          if (pending.length > 0) byCall.set(block.id, clipMiddle(stripPrivate(pending.join("\n\n")), MAX_TEXT_CHARS));
          order.push(block.id);
        }
        drop();
      }
    }
  }
  return { byCall, order, offset: pendingStart ?? base + pos };
}
