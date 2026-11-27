/**
 * Shortens text to about `max` characters by cutting out the middle.
 *
 * The start says what something is and the end says how it turned out (the
 * failing assertion, the last lines of a build), so both are kept. The marker
 * tells the reader, human or model, how much is missing.
 */
export function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.ceil(max * 0.6);
  const tail = max - head;
  return `${text.slice(0, head)} [truncated ${text.length - max} chars] ${text.slice(text.length - tail)}`;
}
