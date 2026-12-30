/**
 * Safe descriptions of failed model calls.
 *
 * Provider error bodies can hold keys, prompts or other private text, so a
 * description built here never contains any part of the raw message: it is
 * chosen from a fixed set of phrases (plus a numeric HTTP status).
 */
export function describeModelError(raw: string | undefined): string {
  if (raw === undefined) return 'the model returned an empty reply';
  // A status is checked first: an error body may hold any words.
  const status = /Provider API error:\s*(\d{3})\b/i.exec(raw) ?? /\bHTTP\s*(\d{3})\b/i.exec(raw);
  if (status) return `the model server answered with HTTP status ${status[1]}`;
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|ECONNRESET|connection reset/i.test(raw)) {
    return 'the model server could not be reached';
  }
  if (/timeout|timed out|aborted/i.test(raw)) {
    return 'the model server did not answer in time';
  }
  return 'the model call failed';
}

/**
 * A failed model call. Keeps the original message, so callers that already
 * match on it see no change, and the original error as `cause`. `reason` is
 * the safe description, fit to show to a user.
 */
export class ModelCallError extends Error {
  readonly reason: string;

  constructor(original: unknown) {
    const message = original instanceof Error ? original.message : String(original ?? 'Unknown error');
    super(message, { cause: original });
    this.name = 'ModelCallError';
    this.reason = describeModelError(message);
  }
}
