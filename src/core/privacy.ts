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

// A line that assigns a literal to something named like a secret, or holds a long token of mixed letters and digits.
const SECRET_LINE = /(?:pass(?:word|wd|phrase)?|secret|token|api[_-]?key|private[_-]?key|credential)\w*["']?\s*[:=]\s*["'`][^"'`]{4,}["'`]|(?<![A-Za-z0-9+/=])(?=(?:[A-Za-z+/=]*[0-9]){4})(?=(?:[0-9+/=]*[A-Za-z]){4})[A-Za-z0-9+/=]{24,}/i;

/** Whether a line of code or output holds what looks like a secret. Such a line is never kept or quoted. */
export const looksSecret = (line: string): boolean => SECRET_LINE.test(line);
