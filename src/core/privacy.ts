const PRIVATE_BLOCK = /<private>[\s\S]*?<\/private>/gi;
// An opening tag with no close hides everything after it: failing closed beats leaking.
const UNCLOSED_PRIVATE = /<private>[\s\S]*$/i;

/** Removes anything the user wrapped in <private> tags. Applied before content leaves the hook process. */
export function stripPrivate(text: string): string {
  return text.replace(PRIVATE_BLOCK, "[private]").replace(UNCLOSED_PRIVATE, "[private]");
}

/** stripPrivate over every string inside a JSON-like value. */
export function stripPrivateDeep<T>(value: T): T {
  if (typeof value === "string") return stripPrivate(value) as T;
  if (Array.isArray(value)) return value.map((v) => stripPrivateDeep(v)) as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) out[key] = stripPrivateDeep(v);
    return out as T;
  }
  return value;
}
