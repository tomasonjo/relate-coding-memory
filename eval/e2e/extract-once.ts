// One real extraction call, to check the LLM path end to end: node eval/e2e/extract-once.ts
import { loadConfig } from "../../src/config.ts";
import { AgentSdkExtractor } from "../../src/extract/agent-sdk.ts";

const extractor = new AgentSdkExtractor({ model: loadConfig().model, log: (m, d) => console.error(m, JSON.stringify(d)) });
const t = Date.now();
const memories = await extractor.extractMemories(
  { project: "shop", projectRoot: "/work/shop", prompt: "Checkout totals are wrong after a price change. Fix it. Also, we always use pnpm here, never npm." },
  [
    { sessionId: "s", toolName: "Read", input: { file_path: "/work/shop/src/cart/total.ts" }, isError: false, at: 1,
      output: "const cache = new Map<string, number>();\nexport function cartTotal(cart: Cart): number {\n  const hit = cache.get(cart.id);\n  if (hit !== undefined) return hit;\n  const total = cart.items.reduce((s, i) => s + i.price * i.qty, 0);\n  cache.set(cart.id, total);\n  return total;\n}" },
    { sessionId: "s", toolName: "Edit", input: { file_path: "/work/shop/src/cart/total.ts", old_string: "const hit = cache.get(cart.id);", new_string: "const hit = cache.get(`${cart.id}:${cart.priceVersion}`);" }, isError: false, at: 2, output: "File updated" },
    { sessionId: "s", toolName: "Bash", input: { command: "pnpm test src/cart" }, isError: false, at: 3, output: "✓ cart total recomputes after price change\n✓ cart total is cached per price version\n2 passed" },
  ],
);
console.log(JSON.stringify(memories, null, 2));
console.error(`elapsed ${Date.now() - t} ms, ${memories.length} memories`);
