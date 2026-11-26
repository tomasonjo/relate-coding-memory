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
];

const config = loadConfig();
const extractor = new AgentSdkExtractor({ model: config.model });

async function judge(c: Case, index: number) {
  const existing: KnowledgeMemory = {
    id: 100 + index, type: "knowledge", kind: c.kind, project: "shop", title: c.existing, narrative: "", facts: [],
    createdAt: Date.UTC(2026, 5, 1), statement: c.existing, status: "active", validFrom: Date.UTC(2026, 5, 1), seenCount: 1, lastSeen: Date.UTC(2026, 5, 1),
  };
  try {
    const [verdict] = await extractor.relateKnowledge({ incoming: { kind: c.kind, statement: c.incoming, appliesTo: c.scope ? [c.scope] : [] }, existing: [existing] });
    const raw = verdict?.relation ?? "unrelated";
    // The same rule the worker applies before a verdict changes the graph.
    const applied = effectiveRelation(raw, verdict?.confidence ?? 0);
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
