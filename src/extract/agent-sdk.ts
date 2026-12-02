import os from "node:os";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { EXTRACTOR_ENV } from "../config.ts";
import type { ExtractedMemory, ExtractedSummary, ExtractionContext, Extractor, KnowledgeRelation, RelationInput, SummaryInput, ToolEvent } from "../core/capture.ts";
import { buildExtractionPrompt, buildRelationBatchPrompt, buildRelationPrompt, buildSummaryPrompt, EXTRACTION_SYSTEM_PROMPT, RELATION_BATCH_SYSTEM_PROMPT, RELATION_SYSTEM_PROMPT, SUMMARY_SYSTEM_PROMPT } from "./prompt.ts";
import { MEMORIES_SCHEMA, parseMemories, parseRelations, parseRelationsBatch, parseSummary, RELATIONS_BATCH_SCHEMA, RELATIONS_SCHEMA, SUMMARY_SCHEMA } from "./schema.ts";

export interface AgentSdkExtractorOptions {
  model: string;
  timeoutMs?: number;
  log?: (message: string, detail?: unknown) => void;
}

/**
 * Extractor backed by the Claude Agent SDK, used as a plain structured-output
 * completion: no tools, no settings, no saved session.
 */
export class AgentSdkExtractor implements Extractor {
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly log: (message: string, detail?: unknown) => void;

  constructor(options: AgentSdkExtractorOptions) {
    this.model = options.model;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.log = options.log ?? (() => {});
  }

  async extractMemories(context: ExtractionContext, events: ToolEvent[]): Promise<ExtractedMemory[]> {
    if (events.length === 0 && !context.prompt?.trim() && !context.agentMessage?.trim()) return [];
    const output = await this.complete(EXTRACTION_SYSTEM_PROMPT, buildExtractionPrompt(context, events), MEMORIES_SCHEMA);
    const replaceable = [...(context.known ?? []).map((k) => k.id), ...(context.alreadyRecorded ?? []).flatMap((r) => (r.id !== undefined ? [r.id] : []))];
    return parseMemories(output, replaceable);
  }

  async summarize(input: SummaryInput): Promise<ExtractedSummary | null> {
    const output = await this.complete(SUMMARY_SYSTEM_PROMPT, buildSummaryPrompt(input), SUMMARY_SCHEMA);
    return parseSummary(output);
  }

  async relateKnowledge(input: RelationInput): Promise<KnowledgeRelation[]> {
    if (input.existing.length === 0) return [];
    const output = await this.complete(RELATION_SYSTEM_PROMPT, buildRelationPrompt(input), RELATIONS_SCHEMA);
    return parseRelations(output, input.existing.map((k) => k.id));
  }

  async relateKnowledgeBatch(inputs: RelationInput[]): Promise<KnowledgeRelation[][]> {
    if (inputs.length === 0) return [];
    const output = await this.complete(RELATION_BATCH_SYSTEM_PROMPT, buildRelationBatchPrompt(inputs), RELATIONS_BATCH_SCHEMA);
    return parseRelationsBatch(output, inputs.map((input) => input.existing.map((k) => k.id)));
  }

  private async complete(systemPrompt: string, prompt: string, schema: object): Promise<unknown> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), this.timeoutMs);
    try {
      const run = query({
        prompt,
        options: {
          model: this.model,
          systemPrompt,
          outputFormat: { type: "json_schema", schema: schema as Record<string, unknown> },
          // No built-in tools: this is a completion, not an agent that may act.
          tools: [],
          // Isolation: no user or project settings, so no plugins and none of this plugin's hooks.
          settingSources: [],
          // No MCP servers either. Without this the account's connectors are loaded into every call:
          // on one machine that was 38,000 tokens of tool definitions, and tools a completion must not have.
          strictMcpConfig: true,
          // Extraction calls must not appear as resumable sessions or be picked up by other tooling.
          persistSession: false,
          // Structured output is delivered through one internal tool call, so one turn is not enough.
          maxTurns: 4,
          // A neutral directory: the model has no tools, but nothing project-specific should load either.
          cwd: os.tmpdir(),
          // Belt and braces for the hook recursion guard, should settings ever load.
          env: { ...process.env, [EXTRACTOR_ENV]: "1" },
          abortController: abort,
        },
      });
      for await (const message of run) {
        if (message.type !== "result") continue;
        if (message.subtype !== "success" || message.is_error || message.structured_output === undefined) {
          throw new Error(`Extraction call failed: ${message.subtype}`);
        }
        this.log("llm call", { model: this.model, turns: message.num_turns, cost_usd: message.total_cost_usd });
        return message.structured_output;
      }
      throw new Error("Extraction call ended without a result.");
    } finally {
      clearTimeout(timer);
    }
  }
}
