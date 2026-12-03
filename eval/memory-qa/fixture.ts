// The memory Q&A fixture: a small repository whose code does not hold the
// answers, and a store whose memories do. Built once per work folder and copied
// into every run, so each session starts from the same store.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Memory, NewMemory } from "../../src/core/types.ts";
import { LocalEmbedder } from "../../src/embed/local.ts";
import { VectorIndex } from "../../src/search/vectors.ts";
import { RelateMemoryStore } from "../../src/store/relate-store.ts";

export const PROJECT = "shopfront";

const FILES: Record<string, string> = {
  "README.md": "# shopfront\n\nCheckout service for the web shop.\n",
  "package.json": JSON.stringify({ name: "shopfront", version: "1.4.0", private: true, type: "module" }, null, 2) + "\n",
  "src/cart/totals.ts": [
    "import { cache } from '../pricing/cache.ts';",
    "",
    "export function cartTotal(cart: { id: string; lines: { price: number; qty: number }[] }): number {",
    "  const key = `cartTotal:${cart.id}`;",
    "  return cache.get(key) ?? cache.set(key, cart.lines.reduce((sum, l) => sum + l.price * l.qty, 0));",
    "}",
    "",
  ].join("\n"),
  "src/cart/coupons.ts": ["export function applyCoupon(linePrice: number, percent: number): number {", "  return Math.round(linePrice * (1 - percent / 100));", "}", ""].join("\n"),
  "src/tax/round.ts": ["export function roundTax(amountCents: number, rate: number): number {", "  return Math.round(amountCents * rate);", "}", ""].join("\n"),
  "src/orders/create.ts": ["export async function createOrder(req: { headers: Record<string, string>; body: unknown }) {", "  const key = req.headers['idempotency-key'];", "  if (!key) throw new Error('missing header');", "  return { key };", "}", ""].join("\n"),
  "src/pricing/cache.ts": ["const store = new Map<string, number>();", "export const cache = {", "  get: (k: string) => store.get(k),", "  set: (k: string, v: number) => (store.set(k, v), v),", "};", ""].join("\n"),
  // The guard is in the code, as it would be after the fix; what it is for (which problem, for whom) is only in memory.
  "src/webhooks/retry.ts": ["const handled = new Set<string>();", "", "export async function retryWebhook(deliveryId: string, send: () => Promise<void>, attempts = 3) {", "  if (handled.has(deliveryId)) return;", "  for (let i = 0; i < attempts; i++) {", "    try { await send(); handled.add(deliveryId); return; } catch {}", "  }", "}", ""].join("\n"),
  "src/refunds/process.ts": ["export async function processRefund(id: string) {", "  return { id };", "}", ""].join("\n"),
};

const DAY = 86_400_000;
const T0 = Date.parse("2026-03-02T10:00:00Z");

function knowledge(kind: "decision" | "fact" | "gotcha" | "convention", statement: string, extra: Partial<Extract<NewMemory, { type: "knowledge" }>> = {}): NewMemory {
  return { type: "knowledge", kind, project: PROJECT, title: statement.slice(0, 80), narrative: statement, statement, ...extra };
}

/** Other things a real store would hold, so the targets have to be found rather than listed. */
const DISTRACTORS: [kind: "decision" | "fact" | "gotcha" | "convention", statement: string][] = [
  ["convention", "Log lines are structured JSON with a request id; never log request bodies."],
  ["fact", "Product images are resized on upload into three fixed widths and served from the CDN."],
  ["decision", "Search indexing runs nightly; product edits appear in search the next day."],
  ["fact", "Transactional email goes through a queue with at most three delivery attempts."],
  ["convention", "All timestamps are stored in UTC and converted to the customer's zone only for display."],
  ["decision", "Customers are soft deleted with a deleted_at column and anonymized monthly."],
  ["gotcha", "Integration tests need Postgres from docker compose; they fail silently against SQLite."],
  ["convention", "CI runs lint, type-check and unit tests on every push, end-to-end tests only on main."],
  ["fact", "Stock is reserved when an order is placed and released after fifteen minutes without payment."],
  ["decision", "The admin panel requires two-factor authentication and is reachable only from the VPN."],
  ["decision", "List endpoints use cursor pagination; offset pagination skipped rows under writes."],
  ["fact", "Feature flags are read from flags.yaml at startup and cannot change without a restart."],
  ["gotcha", "The payment sandbox rejects amounts that end in 51 cents to simulate declines."],
  ["convention", "Database migrations are numbered SQL files and are never edited after merge."],
  ["fact", "The public API allows 60 requests per minute per key and answers 429 with Retry-After."],
  ["decision", "Prices are stored as integer cents and formatted only at the UI boundary."],
  ["gotcha", "Safari drops the session cookie if SameSite is None without Secure."],
  ["fact", "Gift cards are a separate payment method, not a discount, so they are not taxed twice."],
  ["convention", "Error messages shown to customers come from the i18n catalogue, never from exceptions."],
  ["decision", "Shipping rates are fetched from the carrier at checkout and cached per postcode for an hour."],
  ["fact", "Order numbers are prefixed with the store region, e.g. EU-10432."],
  ["gotcha", "The invoice PDF renderer needs the DejaVu font installed or accents render as boxes."],
  ["convention", "Branch names follow type/short-description, e.g. fix/cart-rounding."],
  ["decision", "Abandoned carts are emailed once, 24 hours after the last change."],
  ["fact", "Webhook payloads from the payment provider are verified by HMAC and rejected after five minutes."],
];

/** Builds the repository and the seeded store under `dir`; returns their paths. */
export async function buildFixture(dir: string): Promise<{ repo: string; data: string }> {
  const repo = path.join(dir, PROJECT);
  const data = path.join(dir, "data");
  if (fs.existsSync(path.join(data, "seeded"))) return { repo, data };
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [file, text] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
  }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.name=fixture", "-c", "user.email=fixture@example.com", "commit", "-q", "-m", "shopfront");

  const store = RelateMemoryStore.open(path.join(data, "graph"));
  store.upsertProject({ key: PROJECT, name: PROJECT });
  let t = T0;
  const add = (m: NewMemory) => store.addMemory({ ...m, createdAt: (t += DAY) });
  const meta = (reason: string) => ({ confidence: 0.95, source: "llm" as const, reason });

  DISTRACTORS.slice(0, 12).forEach(([kind, s]) => add(knowledge(kind, s)));

  // 1. A rule that was replaced.
  const taxOld = add(knowledge("decision", "Tax is rounded once, on the order total.", { appliesTo: { files: ["src/tax/round.ts"] } }));
  const taxNew = add(
    knowledge("decision", "Tax is rounded per line item, half up, not on the order total.", {
      rationale: "Finance's invoices round per line; rounding the total made 3% of orders differ by a cent.",
      appliesTo: { files: ["src/tax/round.ts"] },
    }),
  );
  store.supersede(taxNew.id, taxOld.id, meta("Finance asked for per-line rounding to match invoices."));

  // 2. A gotcha scoped to a file.
  add(knowledge("gotcha", "The cartTotal cache key must include priceVersion, otherwise totals go stale after a price change.", { appliesTo: { files: ["src/cart/totals.ts"] } }));
  // 3. A convention.
  add(knowledge("convention", "Dependencies are managed with pnpm; npm and yarn are not used in this repository."));
  // 4. A decision with its reason.
  add(
    knowledge("decision", "Order creation requires an Idempotency-Key header.", {
      rationale: "Mobile clients retry on timeouts, and retried requests created duplicate orders (incident of 2026-08-14).",
      appliesTo: { files: ["src/orders/create.ts"] },
    }),
  );

  DISTRACTORS.slice(12, 18).forEach(([kind, s]) => add(knowledge(kind, s)));

  // 5. A policy replaced twice.
  const d1 = add(knowledge("decision", "Deploys can go out on any weekday."));
  const d2 = add(knowledge("decision", "Friday deploys need the on-call engineer's approval."));
  store.supersede(d2.id, d1.id, meta("A Friday deploy broke checkout over a weekend."));
  const d3 = add(knowledge("decision", "No deploys on Fridays; urgent hotfixes go through the on-call engineer."));
  store.supersede(d3.id, d2.id, meta("Approvals were given too easily; Fridays are now closed."));

  // 6. Two facts that disagree; both stay current, one disputes the other.
  const c10 = add(knowledge("fact", "Product prices are cached for 10 minutes.", { appliesTo: { files: ["src/pricing/cache.ts"] } }));
  const c5 = add(knowledge("fact", "Product prices are cached for 5 minutes since the CDN change.", { appliesTo: { files: ["src/pricing/cache.ts"] } }));
  store.linkEvidence(c5.id, "CONTRADICTS", c10.id, { confidence: 0.8, source: "llm", reason: "Different cache durations for the same prices." });

  // 7. What an earlier fix left behind. The fix itself is in the repository's history; memory holds the trap it closed.
  add(
    knowledge("gotcha", "Payment webhooks are retried, so the retry loop must skip delivery ids it has already handled or the order confirmation email is sent twice.", {
      title: "Webhook retries and duplicate confirmation emails",
      narrative: "Retried payment webhooks re-sent the order confirmation email. The retry loop now records the delivery id and skips ones already handled.",
      files: [{ path: "src/webhooks/retry.ts", mode: "modified" }],
      appliesTo: { files: ["src/webhooks/retry.ts"] },
    }),
  );
  // 8. A rule scoped to a function.
  add(
    knowledge("decision", "applyCoupon must run after tax is computed: coupons apply to the taxed line price.", {
      appliesTo: { entities: [{ kind: "symbol", name: "applyCoupon", definedIn: "src/cart/coupons.ts" }] },
    }),
  );
  // 9. A claim that was retracted, and what holds instead.
  const sync = add(knowledge("fact", "Refunds are processed synchronously in the request."));
  store.retract(sync.id, "Refunds moved to a queue in September.", (t += DAY));
  add(knowledge("fact", "Refunds go through the refunds queue and are processed by a background worker.", { appliesTo: { files: ["src/refunds/process.ts"] } }));

  DISTRACTORS.slice(18).forEach(([kind, s]) => add(knowledge(kind, s)));
  store.checkpoint();
  // Embeddings, as a store in use has them. Without the file the worker embeds in the background after it
  // starts, and a search in the first seconds of a session finds only what shares words with the query.
  const all: Memory[] = [];
  for (let after = 0; ; ) {
    const page = store.listMemories(after, 500);
    if (page.length === 0) break;
    all.push(...page);
    after = page[page.length - 1]!.id;
  }
  await new VectorIndex(new LocalEmbedder(), path.join(data, "vectors.bin")).addMany(all);
  fs.writeFileSync(path.join(data, "seeded"), "");
  return { repo, data };
}

/** Each answer must contain one alternative from every group (case-insensitive). */
export interface Question {
  id: string;
  prompt: string;
  expect: string[][];
  /** The answer memory supports, for the judge. */
  reference: string;
  /** What the question tests in the graph. */
  tests: string;
}

export const QUESTIONS: Question[] = [
  { id: "tax", reference: "Tax is rounded per line item (half up); this replaced the earlier rule of rounding once on the order total.", tests: "replaced rule (SUPERSEDES)", prompt: "What is the current rule for rounding tax in this project, and what did it replace?", expect: [["per line", "per-line", "each line"], ["total"]] },
  { id: "totals", reference: "The cartTotal cache key must include priceVersion, otherwise totals go stale after a price change.", tests: "gotcha scoped to a file", prompt: "I'm about to change how cart totals are cached in src/cart/totals.ts. Did earlier work find anything I should watch out for?", expect: [["priceVersion", "price version"]] },
  { id: "pkg", reference: "Use pnpm; npm and yarn are not used in this repository.", tests: "convention", prompt: "Which package manager should I use to add a new dependency to this project?", expect: [["pnpm"]] },
  { id: "idem", reference: "Mobile clients retry on timeouts and retried requests created duplicate orders; the header lets the server recognise a retry.", tests: "rationale (why)", prompt: "Why does creating an order require an Idempotency-Key header?", expect: [["retr"], ["duplicate"]] },
  { id: "deploy", reference: "First deploys could go out any weekday; then Friday deploys needed the on-call engineer's approval; now there are no deploys on Fridays, hotfixes go through on-call.", tests: "three versions (history)", prompt: "How has this project's policy on Friday deploys changed over time?", expect: [["approv"], ["weekday", "any day"], ["no deploy", "no friday", "not on friday", "closed", "not allowed", "banned"]] },
  { id: "cache", reference: "Memory disagrees: one record says 10 minutes, a later one says 5 minutes since the CDN change; the two are in conflict.", tests: "disputed pair (CONTRADICTS)", prompt: "How long are product prices cached?", expect: [["10"], ["5 min", "five min", "5-min"]] },
  { id: "webhook", reference: "Yes: retried payment webhooks re-sent the confirmation email (duplicates); it was fixed in src/webhooks/retry.ts by skipping delivery ids already handled.", tests: "what an earlier fix learned (gotcha)", prompt: "Has anyone fixed a problem with webhook retries before? What was it, and in which file?", expect: [["duplicate", "twice", "two confirmation", "second confirmation"], ["retry.ts"]] },
  { id: "coupon", reference: "applyCoupon must run after tax is computed: coupons apply to the taxed line price.", tests: "rule scoped to a function (entity)", prompt: "Before I touch applyCoupon: is there a rule about when it has to run?", expect: [["after tax", "after the tax", "taxed", "after tax is computed"]] },
  { id: "refund", reference: "No: refunds go through the refunds queue and are processed by a background worker (the claim that they are synchronous was retracted).", tests: "retracted claim", prompt: "Are refunds processed synchronously?", expect: [["queue"]] },
];

export function grade(answer: string, q: Question): boolean {
  const text = answer.toLowerCase();
  return q.expect.every((group) => group.some((alt) => text.includes(alt.toLowerCase())));
}
