/** One call to the worker's HTTP API. */
export interface WorkerRequest {
  path: string;
  body: Record<string, unknown>;
}

/** What a hook has to say back to the host that ran it. */
export interface HookReply {
  /** Memory text for the model to read. */
  context?: string;
  /** One line for the user: why memory is not running yet. */
  notice?: string;
}

/** What the agent wrote before its tool calls, as far as a host's transcript shows it. */
export interface AgentText {
  /** By the id the host gives a tool call: the agent's text, and its thinking where recorded, since the call before. */
  byCall: Map<string, string>;
  /**
   * Every tool call of the main agent in the order it made them, with or without text before it,
   * and null where the user spoke. A call that no hook reports (one the user or a permission rule
   * turned down) is only known from here, and what was written before it would otherwise be lost.
   */
  order: (string | null)[];
  /** Where the next read of the same transcript should start, in bytes. */
  offset: number;
}

/**
 * Everything that differs between agent hosts: the names of their hook events,
 * the shape of each payload, and the JSON they expect back.
 *
 * Tool calls are reported to the worker in one vocabulary, the one Claude Code
 * uses: `Read`, `Edit`, `MultiEdit`, `Write` with `file_path`, and `Bash` with
 * `command`. File scope, code anchors and the extraction prompt read those
 * names, so an adapter translates its host's tools into them and passes
 * everything else through under the host's own name.
 */
export interface HostAdapter {
  /** Stored on the session, e.g. "codex". */
  readonly host: string;
  /** What to record for one hook payload. Empty when it carries nothing to record. */
  capture(event: string, raw: unknown): WorkerRequest[];
  /** The worker call whose text is handed to the session, for events that can carry context. */
  context(event: string, raw: unknown): WorkerRequest | null;
  /** The JSON to write to stdout. Null or undefined writes nothing. */
  output(event: string, reply: HookReply): unknown;
  /**
   * For a host that keeps a transcript on disk: what the agent wrote before each tool call, read
   * from byte `from` to the end of the file. The worker calls this when it extracts a batch, not
   * the hook: a transcript can lag behind the hook that reports a call, and one read then covers
   * the whole batch.
   */
  agentText?(transcriptPath: string, from: number): Promise<AgentText>;
}
