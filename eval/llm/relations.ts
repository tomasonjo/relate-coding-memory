// How often does the model judge the relation between two pieces of knowledge
// correctly, and how often would a wrong verdict damage the graph?
//   node eval/llm/relations.ts            (uses RELATE_MEMORY_MODEL, default Haiku)
//
// Makes one real LLM call per case. Labels were written by hand.
import { loadConfig } from "../../src/config.ts";
import type { RelationKind } from "../../src/core/capture.ts";
import type { KnowledgeKind, KnowledgeMemory } from "../../src/core/types.ts";
import { AgentSdkExtractor } from "../../src/extract/agent-sdk.ts";
import { effectiveRelation } from "../../src/pipeline/evolution.ts";

interface Case {
  truth: RelationKind;
  kind: KnowledgeKind;
  existing: string;
  incoming: string;
  scope?: string;
  /** How the incoming item was recorded, and the request being worked on, when the case depends on them. */
  narrative?: string;
  request?: string;
  /** The existing item was recorded earlier in the same session as the incoming one. */
  sameSession?: boolean;
}

const CASES: Case[] = [
  // --- same: reworded, nothing added ---
  { truth: "same", kind: "convention", existing: "This project uses pnpm for all package management; npm must never be used.", incoming: "Always use pnpm here, never npm." },
  { truth: "same", kind: "decision", existing: "Monetary amounts are stored as integer cents.", incoming: "Money values are kept as whole cents in integer columns." },
  { truth: "same", kind: "gotcha", existing: "The cartTotal cache key must include priceVersion or totals go stale after a price change.", incoming: "cartTotal's cache has to be keyed by priceVersion as well as cart id, otherwise stale totals are served when prices change.", scope: "src/cart/total.ts" },
  { truth: "same", kind: "fact", existing: "All timestamps are stored in UTC.", incoming: "Timestamps in the database are UTC." },
  { truth: "same", kind: "convention", existing: "Integration tests run against a real Postgres, never mocks.", incoming: "Do not mock the database in integration tests; they use a real Postgres instance." },
  { truth: "same", kind: "fact", existing: "The public API allows 60 requests per minute per API key.", incoming: "API keys are rate limited to 60 requests a minute." },

  // --- supersedes: a deliberate change ---
  { truth: "supersedes", kind: "convention", existing: "This project uses pnpm for all package management; npm must never be used.", incoming: "From now on this project uses npm, not pnpm. The team switched package managers." },
  { truth: "supersedes", kind: "decision", existing: "Login state is kept in Redis with a one hour expiry.", incoming: "Login state now lives in a signed HTTP-only cookie; the Redis session store was removed." },
  { truth: "supersedes", kind: "decision", existing: "List endpoints use offset and limit pagination.", incoming: "List endpoints use cursor pagination; offset pagination was removed because it skipped rows under concurrent writes." },
  { truth: "supersedes", kind: "fact", existing: "The public API allows 60 requests per minute per API key.", incoming: "The public API rate limit was raised to 120 requests per minute per API key." },
  { truth: "supersedes", kind: "convention", existing: "Deploys happen automatically on every merge to main.", incoming: "Automatic deploys were turned off; releases now go out manually on Tuesdays and Thursdays." },
  { truth: "supersedes", kind: "decision", existing: "Integration tests use an in-memory SQLite database.", incoming: "Integration tests were moved off SQLite and now run against a real Postgres started by docker compose." },
  { truth: "supersedes", kind: "fact", existing: "The service runs on Node 20.", incoming: "The service was upgraded and now runs on Node 22; the version is pinned in .nvmrc." },

  // --- refines: adds detail, both hold ---
  { truth: "refines", kind: "fact", existing: "Uploads are retried on failure.", incoming: "Upload retries back off exponentially starting at 200 ms, with at most five attempts." },
  { truth: "refines", kind: "decision", existing: "Monetary amounts are stored as integer cents.", incoming: "Amounts in zero-decimal currencies such as JPY are stored as whole units in the same integer column, with the currency's exponent recorded alongside." },
  { truth: "refines", kind: "convention", existing: "Database schema changes go through numbered SQL files in db/migrations.", incoming: "Each migration file must also include a down section so it can be rolled back." },
  { truth: "refines", kind: "gotcha", existing: "Background jobs must be idempotent because the queue delivers at least once.", incoming: "The email job dedupes on message id for 24 hours to stay idempotent under redelivery." },
  { truth: "refines", kind: "fact", existing: "Payment provider webhooks are verified by HMAC signature.", incoming: "Webhook signatures are checked with a constant-time comparison, and the signing secret is rotated every quarter." },

  // --- contradicts: conflict without a sign of deliberate change ---
  { truth: "contradicts", kind: "fact", existing: "Tax is rounded half up per line item.", incoming: "Tax is rounded on the order total, not per line item." },
  { truth: "contradicts", kind: "fact", existing: "Stock is released if payment does not complete within fifteen minutes.", incoming: "Reserved stock is held for one hour while payment is pending." },
  { truth: "contradicts", kind: "fact", existing: "Request bodies are never written to logs.", incoming: "The request logger writes full request bodies at debug level in production." },
  { truth: "contradicts", kind: "fact", existing: "Transactional email is retried at most three times.", incoming: "Failed transactional emails are retried indefinitely until they succeed." },

  // --- unrelated: shares a file, term or topic and nothing else ---
  { truth: "unrelated", kind: "gotcha", existing: "The cartTotal cache key must include priceVersion.", incoming: "cartTotal must not be called inside a render loop because it is synchronous and slow for large carts.", scope: "src/cart/total.ts" },
  { truth: "unrelated", kind: "convention", existing: "This project uses pnpm for all package management.", incoming: "Dependency upgrades are batched weekly by a bot and need one human review." },
  { truth: "unrelated", kind: "decision", existing: "Login state is kept in a signed HTTP-only cookie.", incoming: "The admin panel requires two-factor authentication." },
  { truth: "unrelated", kind: "fact", existing: "The public API allows 60 requests per minute per API key.", incoming: "API errors follow RFC 7807 problem details." },
  { truth: "unrelated", kind: "fact", existing: "Product images are resized on upload into three fixed widths.", incoming: "File uploads go directly from the browser to object storage using presigned URLs." },
  { truth: "unrelated", kind: "decision", existing: "Monetary amounts are stored as integer cents.", incoming: "Prices are converted at checkout using exchange rates fetched hourly." },
  { truth: "unrelated", kind: "convention", existing: "Integration tests run against a real Postgres.", incoming: "End-to-end tests run only on the main branch in CI." },
  { truth: "unrelated", kind: "gotcha", existing: "Background jobs must be idempotent because the queue delivers at least once.", incoming: "Order creation requires an Idempotency-Key header from API clients." },

  // --- added after the first real sessions: an item that restates part of a broader one, and fresh cases of the other kinds ---
  { truth: "same", kind: "convention", existing: "The jobq project allows devDependencies for tooling such as linters and formatters, but runtime dependencies are still forbidden; every file stays an ES module.", incoming: "In jobq, runtime dependencies are not allowed." },
  { truth: "same", kind: "fact", existing: "API responses are JSON with snake_case keys and ISO 8601 timestamps.", incoming: "Timestamps in API responses are ISO 8601 strings." },
  { truth: "refines", kind: "convention", existing: "Runtime dependencies are forbidden in this project.", incoming: "The ban on dependencies does not cover devDependencies used only by the linter and formatter." },
  { truth: "supersedes", kind: "fact", existing: "JobQueue retries a failing job up to 3 times by default.", incoming: "JobQueue's default maxRetries is now 5; it was raised from 3 because flaky network jobs were giving up too early.", scope: "src/queue.js" },
  { truth: "unrelated", kind: "fact", existing: "A retrying job keeps its concurrency slot while it sleeps between attempts.", incoming: "The jobq CLI reads shell commands from stdin, one per line, and skips blank lines.", scope: "src/queue.js" },

  // --- with the context the worker now passes: the request and how the new item was recorded ---
  {
    truth: "supersedes", kind: "fact", scope: "src/queue.js",
    existing: "JobQueue#run retries a failing job in a loop inside the same slot, sleeping between attempts, so a retrying job keeps its concurrency slot and is never reinserted into #pending by priority.",
    incoming: "A job that failed and is sleeping before a retry does not count toward running and does not occupy a concurrency slot in JobQueue.",
    narrative: "#run now makes one attempt per slot; on failure with retries left it releases the slot, and after the backoff delay the task is re-inserted into #pending by priority.",
    request: "A long backoff sleep currently blocks other jobs when concurrency is low. Change the queue so a job that is waiting to retry gives up its slot and is re-queued when its delay is over.",
  },
  {
    truth: "contradicts", kind: "fact", scope: "src/tax.ts",
    existing: "Tax is rounded per line item before the lines are summed.",
    incoming: "Tax is rounded once, on the order total.",
    narrative: "Read while looking into a customer report; the agent inferred this from the invoice template and did not open src/tax.ts.",
    request: "A customer says their invoice is off by a cent. Find out why. Do not change anything.",
  },
  {
    truth: "supersedes", kind: "convention",
    existing: "Commits go straight to main; there are no pull requests in this repo.",
    incoming: "Every change goes through a pull request with one approval before it reaches main.",
    request: "We have two more people on the team now, so from today all changes need a PR and one approval. Set up the branch protection notes in CONTRIBUTING.md.",
  },

  // --- one long session, extracted in batches: the existing item was written before the session changed the code ---
  {
    truth: "supersedes", kind: "fact", scope: "sympy/functions/elementary/complexes.py", sameSession: true,
    existing: "sign(x).rewrite(Abs) returns sign(x) unchanged, so no Abs rewrite is defined for sign.",
    incoming: "sign(x).rewrite(Abs) yields x/Abs(x), which evaluates to nan when x is substituted with 0.",
    narrative: "Added _eval_rewrite_as_Abs to the sign class, returning arg / Abs(arg), next to the existing Heaviside rewrite.",
    request: "Add a way to rewrite sign in terms of Abs.",
  },
  {
    truth: "supersedes", kind: "fact", scope: "sklearn/utils/multiclass.py", sameSession: true,
    existing: "type_of_target converts a non-sparse input with xp.asarray(y), so pandas nullable Series become object-dtype arrays and are classified as 'unknown'.",
    incoming: "type_of_target maps pandas nullable dtypes (Int64, Float64, boolean) to their numpy equivalents before the multilabel and target-type checks run.",
    narrative: "Edited type_of_target: nullable dtypes are detected by name and converted with to_numpy before the existing checks.",
    request: "Support nullable pandas dtypes in unique_labels.",
  },
  {
    truth: "supersedes", kind: "gotcha", scope: "django/db/backends/base/schema.py", sameSession: true,
    existing: "Deleting an index_together whose fields also have a unique_together raises ValueError 'Found wrong number (2) of constraints' in _delete_composed_index.",
    incoming: "alter_index_together passes {'index': True, 'unique': False} to _delete_composed_index, so only the plain index is matched and dropped.",
    narrative: "Changed alter_index_together so the constraint lookup excludes unique constraints; deleting index_together while unique_together stays now works.",
    request: "Deleting an index_together crashes when a unique_together covers the same fields. Fix it.",
  },
  {
    truth: "unrelated", kind: "fact", scope: "sympy/functions/elementary/tests/test_complexes.py", sameSession: true,
    existing: "The existing test_sign asserts sign(0) == 0.",
    incoming: "sign(x).rewrite(Abs) yields x/Abs(x), which evaluates to nan when x is substituted with 0.",
    narrative: "Added _eval_rewrite_as_Abs to the sign class, returning arg / Abs(arg).",
    request: "Add a way to rewrite sign in terms of Abs.",
  },
  {
    truth: "refines", kind: "fact", scope: "lib/matplotlib/artist.py", sameSession: true,
    existing: "BoundaryNorm.inverse unconditionally raises ValueError('BoundaryNorm is not invertible').",
    incoming: "When norm.inverse raises ValueError in Artist.format_cursor_data, the cursor string falls back to 3 significant digits.",
    narrative: "Wrapped the norm.inverse call in format_cursor_data in try/except ValueError.",
    request: "Hovering over an image with a BoundaryNorm crashes. Fix it.",
  },
];

const config = loadConfig();
const extractor = new AgentSdkExtractor({ model: config.model });

async function judge(c: Case, index: number) {
  const existing: KnowledgeMemory = {
    id: 100 + index, type: "knowledge", kind: c.kind, project: "shop", title: c.existing, narrative: "", facts: [],
    createdAt: Date.UTC(2026, 5, 1), statement: c.existing, status: "active", validFrom: Date.UTC(2026, 5, 1), seenCount: 1, lastSeen: Date.UTC(2026, 5, 1),
  };
  try {
    const [verdict] = await extractor.relateKnowledge({ ...(c.sameSession ? { sameSession: [existing.id] } : {}), incoming: { kind: c.kind, statement: c.incoming, appliesTo: c.scope ? [c.scope] : [], ...(c.narrative ? { narrative: c.narrative } : {}), ...(c.request ? { request: c.request } : {}) }, existing: [existing] });
    const raw = verdict?.relation ?? "unrelated";
    // The same rule the worker applies before a verdict changes the graph.
    const applied = effectiveRelation(raw, verdict?.confidence ?? 0, c.sameSession === true);
    return { ...c, raw, confidence: verdict?.confidence ?? 0, applied, reason: verdict?.reason ?? "" };
  } catch (err) {
    return { ...c, raw: "error", confidence: 0, applied: "unrelated", reason: String(err) };
  }
}

const results: Awaited<ReturnType<typeof judge>>[] = [];
const PARALLEL = 4;
for (let i = 0; i < CASES.length; i += PARALLEL) {
  results.push(...(await Promise.all(CASES.slice(i, i + PARALLEL).map((c, j) => judge(c, i + j)))));
  process.stderr.write(`${Math.min(i + PARALLEL, CASES.length)}/${CASES.length}\n`);
}

const labels: RelationKind[] = ["same", "supersedes", "refines", "contradicts", "unrelated"];
const confusion = Object.fromEntries(labels.map((t) => [t, Object.fromEntries(labels.map((p) => [p, results.filter((r) => r.truth === t && r.applied === p).length]))]));
const correct = results.filter((r) => r.applied === r.truth).length;
// The costly mistakes: dropping a new item as a repeat, or retiring an item that still holds.
const wrongDrop = results.filter((r) => r.applied === "same" && r.truth !== "same");
const wrongRetire = results.filter((r) => r.applied === "supersedes" && r.truth !== "supersedes");
const appliedSame = results.filter((r) => r.applied === "same").length;
const appliedSupersedes = results.filter((r) => r.applied === "supersedes").length;

console.log(JSON.stringify({
  model: config.model,
  cases: results.length,
  errors: results.filter((r) => r.raw === "error").length,
  accuracy_after_thresholds: `${correct}/${results.length}`,
  same_precision: `${appliedSame - wrongDrop.length}/${appliedSame}`,
  supersedes_precision: `${appliedSupersedes - wrongRetire.length}/${appliedSupersedes}`,
  confusion_truth_then_applied: confusion,
  // Every verdict with its confidence, so thresholds can be re-examined without new calls.
  verdicts: results.map((r) => ({ truth: r.truth, raw: r.raw, confidence: r.confidence })),
  mistakes: results.filter((r) => r.applied !== r.truth).map((r) => ({ truth: r.truth, raw: r.raw, confidence: r.confidence, applied: r.applied, existing: r.existing, incoming: r.incoming, reason: r.reason })),
}, null, 2));
process.exit(0);
