const DIGITS = /^[0-9]+$/;

export type TelegramOwnerIdClass =
  | { kind: 'unset' }
  | { kind: 'valid'; id: string }
  | { kind: 'malformed' };

/**
 * Classify a configured owner id. Unset (undefined, null, or a string that is
 * empty after trim) is legacy mode. A positive safe integer or a digit string
 * is valid. Anything else is set but malformed: nobody is the owner then.
 */
export function classifyTelegramOwnerId(raw: unknown): TelegramOwnerIdClass {
  if (raw === undefined || raw === null) return { kind: 'unset' };
  if (typeof raw === 'string' && raw.trim() === '') return { kind: 'unset' };
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return { kind: 'valid', id: String(raw) };
  if (typeof raw === 'string' && DIGITS.test(raw.trim())) return { kind: 'valid', id: raw.trim() };
  return { kind: 'malformed' };
}
