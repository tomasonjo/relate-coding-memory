/**
 * Is what the memory plugin presented as current actually true of the code?
 *
 *   node eval/swe-context/verify.ts --work <dir> --labels relate,relate-v2 [--section current|absent] [-j 4]
 *
 * For each solved task, takes the lines the plugin listed under "What currently
 * holds" at session start and has a model check each one against the task's
 * untouched checkout (read-only tools, no memory, no plugin). The judge does not
 * know which version of the plugin wrote a line, or which section it came from.
 * With `--section absent` it checks the knowledge listed under "Not in the code
 * now" instead: those should come out false. A run made with `run.ts memory` has
 * no solve; its context.md is read instead.
 * Writes <work>/verify.json.
 */
import fs from "node:fs";
import path from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { EXTRACTOR_ENV } from "../../src/config.ts";

const JUDGE_MODEL = "claude-sonnet-5-5";
type Verdict = "true" | "false" | "not_code" | "unknown";

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdicts"],
  properties: {
    verdicts: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["n", "verdict", "evidence"],
        properties: {
          n: { type: "integer", description: "The statement's number." },
          verdict: { type: "string", enum: ["true", "false", "not_code", "unknown"] },
          evidence: { type: "string", description: "One sentence: the file and what it shows." },
        },
      },
    },
  },
} as const;

const SYSTEM = `You check statements about a code repository against the code itself. The working directory is a checkout of the repository at one commit. Use Read, Grep and Glob to look at the code; do not run anything and do not change anything.

For each numbered statement give one verdict:
- true: the code in this checkout is structured or behaves as the statement says.
- false: the code in this checkout contradicts it. The function, branch, argument or behaviour it describes is absent or different here.
- not_code: the statement is about the machine, the interpreter, installing or running things, or how to carry out a task. It cannot be checked by reading the repository.
- unknown: it is about the code but you could not settle it by reading.

Judge only against this checkout. A statement that describes a fix or a feature is false if this checkout does not contain that fix or feature, however reasonable it sounds.`;

// The second heading of "absent" is what the section was called before knowledge could rest on quoted lines.
const SECTIONS = { current: ["## What currently holds"], absent: ["## Not in the code now", "## Earlier work that is not in the code now"] } as const;

/** The knowledge lines of one section of a session-start context, without their bullets. */
function claimsOf(text: string, titles: readonly string[]): string[] {
  const section = text.split(/\n(?=## )/).find((part) => titles.some((title) => part.startsWith(title)));
  // Knowledge lines start with their tag. The files a line is listed with and the reason a decision or a gotcha is
  // shown with are left off: the statement is what is checked, as it was before a line carried its reason.
  return section ? section.split("\n").filter((line) => /^- \[[a-z]+ #\d+\]/.test(line)).map((line) => line.slice(2).replace(/ — [^—]*$/, "").replace(/ Why: .*$/, "")) : [];
}

/** The same, from the run folder of one task: the context its solve session was given, or the one `run.ts memory` saved. */
function claimsIn(dir: string, titles: readonly string[]): string[] | undefined {
  const trace = path.join(dir, "solve.jsonl");
  const saved = path.join(dir, "context.md");
  if (!fs.existsSync(trace)) return fs.existsSync(saved) ? claimsOf(fs.readFileSync(saved, "utf8"), titles) : undefined;
  for (const raw of fs.readFileSync(trace, "utf8").split("\n")) {
    if (!raw.includes("hook_response")) continue;
    let text = "";
    try {
      const event = JSON.parse(raw) as { output?: string; stdout?: string };
      text = (JSON.parse(String(event.output ?? event.stdout ?? "")) as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext ?? "";
    } catch {
      continue;
    }
    if (text) return claimsOf(text, titles);
  }
  return [];
}

async function judge(checkout: string, claims: string[]): Promise<{ n: number; verdict: Verdict; evidence: string }[]> {
  // The plugin's own tags (kind, id, dispute warning) are removed: the judge sees the statement alone.
  const statements = claims.map((line, index) => `${index + 1}. ${line.replace(/^\[[a-z]+ #\d+\]\s*(\((?:DISPUTED|NOT IN THE CODE)[^)]*\)\s*)*/, "")}`);
  const run = query({
    prompt: `Check these statements against the code in the working directory.\n\n${statements.join("\n")}`,
    options: {
      model: JUDGE_MODEL,
      systemPrompt: SYSTEM,
      outputFormat: { type: "json_schema", schema: SCHEMA as unknown as Record<string, unknown> },
      tools: ["Read", "Grep", "Glob"],
      allowedTools: ["Read", "Grep", "Glob"],
      settingSources: [],
      persistSession: false,
      maxTurns: 60,
      cwd: checkout,
      env: { ...process.env, [EXTRACTOR_ENV]: "1" },
    },
  });
  for await (const message of run) {
    if (message.type !== "result") continue;
    if (message.subtype !== "success" || message.structured_output === undefined) throw new Error(`judge failed: ${message.subtype}`);
    return (message.structured_output as { verdicts: { n: number; verdict: Verdict; evidence: string }[] }).verdicts;
  }
  throw new Error("judge ended without a result");
}

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
};
const work = path.resolve(flag("--work") ?? "");
const labels = (flag("--labels") ?? "relate").split(",");
const jobs = Number(flag("-j") ?? 4);
const section = (flag("--section") ?? "current") as keyof typeof SECTIONS;
const tasks = JSON.parse(fs.readFileSync(path.join(work, "tasks.json"), "utf8")) as { id: string; repo: string; role?: string }[];
const out = path.join(work, "verify.json");
const rows: Record<string, unknown>[] = fs.existsSync(out) ? (JSON.parse(fs.readFileSync(out, "utf8")) as Record<string, unknown>[]) : [];

const queue = labels.flatMap((label) => tasks.map((task) => ({ label, task }))).filter(({ label, task }) => !rows.some((row) => row.label === label && row.task === task.id && (row.section ?? "current") === section));
await Promise.all(
  Array.from({ length: jobs }, async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const { label, task } = item;
      const claims = claimsIn(path.join(work, "runs", label, task.id), SECTIONS[section]);
      if (!claims) continue;
      // The seed is the task's commit as fetched; the run's own checkout has the solver's patch in it.
      const checkout = path.join(work, "seeds", task.id, task.repo.split("/")[1] ?? "");
      try {
        const verdicts = claims.length > 0 ? await judge(checkout, claims) : [];
        rows.push({ label, task: task.id, set: task.role ?? "pilot", section, claims: claims.map((claim, index) => ({ claim, ...(verdicts.find((v) => v.n === index + 1) ?? { verdict: "unknown", evidence: "no verdict returned" }) })) });
        console.log(`${label} ${task.id}: ${claims.length} claims, ${verdicts.filter((v) => v.verdict === "false").length} false`);
      } catch (error) {
        console.log(`${label} ${task.id}: FAILED ${String(error).slice(0, 200)}`);
      }
      fs.writeFileSync(out, JSON.stringify(rows, null, 1));
    }
  }),
);

for (const set of ["pilot", "holdout"]) {
  for (const label of labels) {
    const claims = rows.filter((row) => row.label === label && row.set === set && (row.section ?? "current") === section).flatMap((row) => row.claims as { verdict: Verdict }[]);
    const count = (verdict: Verdict): number => claims.filter((c) => c.verdict === verdict).length;
    console.log(`${set} ${label}: ${claims.length} shown as ${section === "current" ? "current" : "not in the code"}: ${count("true")} true, ${count("false")} false, ${count("not_code")} not about code, ${count("unknown")} unknown`);
  }
}
process.exit(0);
