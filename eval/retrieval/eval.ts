// Retrieval quality with the real local embedder: node eval/retrieval/eval.ts
//
// A small hand-written knowledge base for an imaginary web shop, queried two ways:
// with the wording a developer would use that shares few words with the stored
// text ("paraphrase"), and with the stored terms themselves ("keyword").
// Compares text search alone against text plus vectors, and checks that a
// query matching superseded wording returns the current version first.
import { LocalEmbedder } from "../../src/embed/local.ts";
import { RecallService } from "../../src/pipeline/recall.ts";
import { LexicalIndex } from "../../src/search/lexical.ts";
import { VectorIndex } from "../../src/search/vectors.ts";
import { RelateMemoryStore } from "../../src/store/relate-store.ts";

const P = "shop";

const KNOWLEDGE: [key: string, statement: string][] = [
  ["pnpm", "This project uses pnpm for installing dependencies and running scripts; npm and yarn are not used."],
  ["cache-key", "The cartTotal cache key must include priceVersion, otherwise totals go stale after a price change."],
  ["session-cookie", "Login state is kept in a signed, HTTP-only cookie; there is no server-side session store."],
  ["token-refresh", "Access token refresh is serialized behind a mutex because two concurrent refreshes invalidate each other."],
  ["migrations", "Database schema changes go through numbered SQL files in db/migrations and are never edited after merge."],
  ["money", "Monetary amounts are stored as integer cents and formatted only at the UI boundary."],
  ["rounding", "Tax is rounded half up per line item, not on the order total."],
  ["feature-flags", "Feature flags are read from flags.yaml at startup and cannot change without a restart."],
  ["webhooks", "Payment provider webhooks are verified by HMAC signature and rejected if older than five minutes."],
  ["idempotency", "Order creation requires an Idempotency-Key header so that retried requests do not create duplicate orders."],
  ["rate-limit", "The public API allows 60 requests per minute per API key and answers 429 with a Retry-After header."],
  ["logging", "Request bodies are never written to logs because they can contain card data."],
  ["images", "Product images are resized on upload into three fixed widths and served from the CDN."],
  ["search-index", "The product search index is rebuilt nightly; edits to a product appear in search the next day."],
  ["email", "Transactional email is sent through a queue with at most three delivery attempts."],
  ["timezones", "All timestamps are stored in UTC and converted to the customer's zone only when displayed."],
  ["soft-delete", "Customers are never hard deleted; a deleted_at column hides them and a monthly job anonymizes them."],
  ["test-db", "Integration tests run against a real Postgres started by docker compose, never against mocks."],
  ["ci", "Continuous integration runs lint, type-check and unit tests on every push, and end-to-end tests only on main."],
  ["deploy", "Deploys go out on Tuesdays and Thursdays; Friday deploys need the on-call engineer's approval."],
  ["inventory", "Stock is reserved when an order is placed and released if payment does not complete within fifteen minutes."],
  ["currency", "Prices are held in the shop's base currency and converted at checkout using rates fetched hourly."],
  ["admin-auth", "The admin panel requires two-factor authentication and is reachable only from the office VPN."],
  ["pagination", "List endpoints use cursor pagination; offset pagination was removed because it skipped rows under writes."],
  ["errors", "API errors follow RFC 7807 problem details with a stable machine-readable code field."],
  ["uploads", "File uploads go directly from the browser to object storage using short-lived presigned URLs."],
  ["background-jobs", "Background jobs must be idempotent because the queue delivers at least once."],
  ["config", "Configuration comes only from environment variables validated at boot; there are no config files in production."],
  ["dependencies", "Dependency upgrades are batched weekly by a bot and need one human review."],
  ["a11y", "Every interactive element must be reachable by keyboard and have a visible focus ring."],
  ["i18n", "User-facing strings live in locale files keyed by message id; no literal text in components."],
  ["coupon", "A coupon applies to the subtotal before tax and can never make an order total negative."],
  ["shipping", "Shipping cost is computed from package weight bands, not from item count."],
  ["refunds", "Refunds are issued to the original payment method and restore reserved stock."],
  ["secrets", "Secrets are injected at runtime from the vault and never committed, even encrypted."],
  ["node-version", "The service runs on Node 22 and the version is pinned in .nvmrc and the Dockerfile."],
];

const QUERIES: { kind: "paraphrase" | "keyword"; query: string; expect: string }[] = [
  { kind: "paraphrase", query: "which package manager should I use", expect: "pnpm" },
  { kind: "paraphrase", query: "why does the basket show an outdated amount after we change what things cost", expect: "cache-key" },
  { kind: "paraphrase", query: "where do we remember that a user is signed in", expect: "session-cookie" },
  { kind: "paraphrase", query: "how do I alter a table in the database", expect: "migrations" },
  { kind: "paraphrase", query: "floating point dollars or something else for amounts", expect: "money" },
  { kind: "paraphrase", query: "can I toggle an experiment without redeploying", expect: "feature-flags" },
  { kind: "paraphrase", query: "how do we know a callback from Stripe is genuine", expect: "webhooks" },
  { kind: "paraphrase", query: "customer clicked buy twice, will they be charged twice", expect: "idempotency" },
  { kind: "paraphrase", query: "how many calls can a client make before being throttled", expect: "rate-limit" },
  { kind: "paraphrase", query: "is it ok to print the incoming payload for debugging", expect: "logging" },
  { kind: "paraphrase", query: "I edited an item, why can't I find it yet", expect: "search-index" },
  { kind: "paraphrase", query: "do we erase a person's account when they ask", expect: "soft-delete" },
  { kind: "paraphrase", query: "should I stub the database in tests", expect: "test-db" },
  { kind: "paraphrase", query: "can I ship on a Friday afternoon", expect: "deploy" },
  { kind: "paraphrase", query: "what happens to held items if the card is declined", expect: "inventory" },
  { kind: "paraphrase", query: "how do clients page through long result sets", expect: "pagination" },
  { kind: "paraphrase", query: "a worker ran the same task twice, is that expected", expect: "background-jobs" },
  { kind: "paraphrase", query: "where do API keys and passwords come from at runtime", expect: "secrets" },
  { kind: "keyword", query: "priceVersion cartTotal", expect: "cache-key" },
  { kind: "keyword", query: "token refresh mutex", expect: "token-refresh" },
  { kind: "keyword", query: "tax rounding line item", expect: "rounding" },
  { kind: "keyword", query: "Idempotency-Key header", expect: "idempotency" },
  { kind: "keyword", query: "Retry-After 429", expect: "rate-limit" },
  { kind: "keyword", query: "presigned URLs object storage", expect: "uploads" },
  { kind: "keyword", query: "RFC 7807 problem details", expect: "errors" },
  { kind: "keyword", query: "coupon subtotal negative", expect: "coupon" },
  { kind: "keyword", query: ".nvmrc Node version", expect: "node-version" },
  { kind: "keyword", query: "two-factor admin VPN", expect: "admin-auth" },
  { kind: "keyword", query: "locale files message id", expect: "i18n" },
  { kind: "keyword", query: "shipping weight bands", expect: "shipping" },
];

/** Earlier wording that was later replaced: the query uses the old terms. */
const SUPERSEDED: { old: string; current: string; query: string }[] = [
  { old: "Login state is kept in Redis with a one hour expiry.", current: "session-cookie", query: "redis session expiry" },
  { old: "This project uses yarn workspaces for dependency management.", current: "pnpm", query: "yarn workspaces" },
  { old: "List endpoints use offset and limit query parameters.", current: "pagination", query: "offset limit parameters" },
  { old: "Integration tests use an in-memory SQLite database.", current: "test-db", query: "in-memory SQLite tests" },
  { old: "Feature flags are fetched from LaunchDarkly on every request.", current: "feature-flags", query: "LaunchDarkly flags" },
  { old: "Deploys happen automatically on every merge to main.", current: "deploy", query: "automatic deploy on merge" },
];

async function run() {
  const store = RelateMemoryStore.open(":memory:");
  const embedder = new LocalEmbedder();
  const lexicalOnly = new RecallService(store, { lexical: new LexicalIndex() });
  const hybrid = new RecallService(store, { lexical: new LexicalIndex(), vector: new VectorIndex(embedder) });

  const idOf = new Map<string, number>();
  const add = (statement: string) => {
    const memory = store.addMemory({ type: "knowledge", kind: "decision", project: P, title: statement.slice(0, 80), narrative: "", statement });
    lexicalOnly.index(memory);
    hybrid.index(memory);
    return memory.id;
  };
  for (const [key, statement] of KNOWLEDGE) idOf.set(key, add(statement));
  for (const item of SUPERSEDED) {
    const oldId = add(item.old);
    store.supersede(idOf.get(item.current) as number, oldId, { confidence: 0.9, source: "llm", reason: "eval" });
  }
  await hybrid.idle();

  const score = async (recall: RecallService, kind: string) => {
    const queries = QUERIES.filter((q) => q.kind === kind);
    let hit1 = 0, hit3 = 0, mrr = 0;
    const misses: string[] = [];
    for (const q of queries) {
      const results = await recall.search(P, q.query, { limit: 10 });
      const rank = results.findIndex((r) => r.memory.id === idOf.get(q.expect)) + 1;
      if (rank === 1) hit1++;
      if (rank >= 1 && rank <= 3) hit3++;
      else misses.push(q.query);
      if (rank > 0) mrr += 1 / rank;
    }
    return { queries: queries.length, hit_at_1: hit1, hit_at_3: hit3, mrr: Math.round((mrr / queries.length) * 100) / 100, missed_top3: misses };
  };

  const currency = async (recall: RecallService) => {
    let currentFirst = 0, oldLabelled = 0, oldUnlabelled = 0;
    for (const item of SUPERSEDED) {
      const results = await recall.search(P, item.query, { limit: 10 });
      if (results[0]?.memory.id === idOf.get(item.current)) currentFirst++;
      for (const r of results) {
        if (r.memory.type !== "knowledge" || r.memory.status !== "superseded") continue;
        if (r.why.some((w) => w.startsWith("superseded by"))) oldLabelled++;
        else oldUnlabelled++;
      }
    }
    return { cases: SUPERSEDED.length, current_version_ranked_first: currentFirst, superseded_shown_labelled: oldLabelled, superseded_shown_unlabelled: oldUnlabelled };
  };

  const report = {
    knowledge_items: KNOWLEDGE.length + SUPERSEDED.length,
    embedder: embedder.model,
    paraphrase: { text_only: await score(lexicalOnly, "paraphrase"), text_plus_vectors: await score(hybrid, "paraphrase") },
    keyword: { text_only: await score(lexicalOnly, "keyword"), text_plus_vectors: await score(hybrid, "keyword") },
    superseded_wording: { text_only: await currency(lexicalOnly), text_plus_vectors: await currency(hybrid) },
  };
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

await run();
