import type { MessageEnvelope } from '@ontofelia/core';
import { classifyTelegramOwnerId } from '@ontofelia/core';

// The classifier lives in core so the CLI and the gateway decide with the same rule.
export { classifyTelegramOwnerId } from '@ontofelia/core';
export type { TelegramOwnerIdClass } from '@ontofelia/core';

export type TelegramSender = MessageEnvelope['sender'];

const DIGITS = /^[0-9]+$/;

/**
 * Normalise a configured owner id (string or number) to a digit string, or
 * undefined when unset or malformed. Callers that must tell the two apart use
 * `classifyTelegramOwnerId`; `undefined` here must never be read as legacy mode.
 */
export function normalizeTelegramOwnerId(raw: unknown): string | undefined {
  const c = classifyTelegramOwnerId(raw);
  return c.kind === 'valid' ? c.id : undefined;
}

/**
 * Single place that decides who a Telegram sender is.
 *
 * - `ownerId` set and equal to `fromId`: the owner (identity `owner`, so the
 *   owner's existing sessions and private graph stay theirs).
 * - `ownerId` set and different: a non-owner with its own identity
 *   `telegram:<fromId>`. The runtime uses `sender.id` as the user id of the
 *   per-user graph and as the session peer, so this person gets a private
 *   store and no owner rights.
 * - `ownerId` unset (undefined, null, blank): legacy mode, every sender is the owner.
 * - `ownerId` set but malformed: fail closed, nobody is the owner; every sender
 *   gets the non-owner identity `telegram:<fromId>`.
 *
 * Returns null when `fromId` is not a plain digit string; the caller must drop
 * the message (the id ends up in graph URIs).
 */
export function resolveTelegramSender(
  fromId: string | number,
  displayName: string | undefined,
  ownerId?: string | number,
): TelegramSender | null {
  const from = typeof fromId === 'number' ? String(fromId) : fromId;
  if (!DIGITS.test(from)) return null;
  const owner = classifyTelegramOwnerId(ownerId);
  if (owner.kind === 'unset' || (owner.kind === 'valid' && owner.id === from)) {
    return { id: 'owner', channelPrefix: 'telegram', displayName, isOwner: true };
  }
  return { id: `telegram:${from}`, channelPrefix: 'telegram', displayName, isOwner: false };
}
