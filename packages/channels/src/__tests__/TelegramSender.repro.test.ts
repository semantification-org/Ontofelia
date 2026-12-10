/**
 * Guards: a configured but malformed owner id makes nobody the owner.
 *
 * `normalizeTelegramOwnerId('abc')` returns `undefined`, which must not be read
 * as "no owner configured" (legacy mode: everybody is the owner). An unset owner
 * id is legacy mode; a set but malformed one fails closed, so every approved
 * sender is a non-owner. The regular config schema rejects such a value, so it
 * is reachable only through a config that bypasses validation. The controls show
 * that a valid owner id still makes exactly that sender the owner.
 */
import { describe, it, expect } from 'vitest';
import type { MessageEnvelope } from '@ontofelia/core';
import { TelegramAdapter } from '../telegram/TelegramAdapter.js';
import { resolveTelegramSender } from '../telegram/TelegramSender.js';
import type { PairingStore } from '../pairing/PairingStore.js';
import type { AllowlistStore } from '../pairing/AllowlistStore.js';

const OWNER = '1000001';
const FRIEND = '2000002';
const MALFORMED: unknown[] = ['abc', '12 3', '-5', '1.5', 0, -7, 1.5];

async function makeAdapter(config: Record<string, unknown>, allowed: string[]) {
  const pairing = { createRequest: async () => ({ code: 'X' }) } as unknown as PairingStore;
  const allowlist = { isAllowed: async (_c: string, id: string) => allowed.includes(id) } as unknown as AllowlistStore;
  const adapter = new TelegramAdapter(pairing, allowlist);
  await adapter.initialize(config as never);
  const seen: MessageEnvelope[] = [];
  adapter.onMessage(async (e) => { seen.push(e); });
  return { adapter, seen };
}

const dm = (fromId: number) => ({
  message_id: 7, date: 1_700_000_000, text: 'hello',
  chat: { id: fromId, type: 'private' },
  from: { id: fromId, first_name: 'Someone', username: `u${fromId}` },
}) as never;

describe('a malformed owner id never makes anybody the owner', () => {
  it('resolver: no sender becomes the owner when the owner id is malformed', () => {
    for (const bad of MALFORMED) {
      expect(resolveTelegramSender(FRIEND, 'bob', bad as string)?.isOwner ?? false, `owner id ${JSON.stringify(bad)}`).toBe(false);
    }
  });

  it('adapter: an approved sender is not delivered as the owner when the owner id is malformed', async () => {
    const { adapter, seen } = await makeAdapter({ ownerId: 'abc' }, [FRIEND]);
    await adapter.handleMessage(dm(Number(FRIEND)));
    expect(seen.every((e) => e.sender.isOwner === false)).toBe(true);
  });

  it('control, resolver: a valid owner id makes exactly that sender the owner', () => {
    expect(resolveTelegramSender(OWNER, 'a', OWNER)?.isOwner).toBe(true);
    expect(resolveTelegramSender(FRIEND, 'b', OWNER)?.isOwner).toBe(false);
  });

  it('control, adapter: a valid owner id makes exactly that sender the owner', async () => {
    const { adapter, seen } = await makeAdapter({ ownerId: OWNER }, [OWNER, FRIEND]);
    await adapter.handleMessage(dm(Number(OWNER)));
    await adapter.handleMessage(dm(Number(FRIEND)));
    expect(seen.map((e) => e.sender.isOwner)).toEqual([true, false]);
  });
});
