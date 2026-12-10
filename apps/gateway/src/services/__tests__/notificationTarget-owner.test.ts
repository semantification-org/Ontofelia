import { describe, it, expect } from 'vitest';
import { resolveTelegramSender } from '@ontofelia/channels';
import { resolveOwnerTarget } from '../notificationTarget.js';

// A proactive owner notification must never be addressed to a user whom the
// gateway's own identity check treats as a non-owner. The resolver is called
// here as the gateway wires it: the configured target, the owner chat id, the
// configured owner id and the allowlist sender ids are passed in.

const OWNER_ID = '111';

function isOwnerWith(userId: string, ownerId: string | undefined): boolean {
  return resolveTelegramSender(userId, undefined, ownerId)?.isOwner === true;
}

function isOwnerPerGateway(userId: string): boolean {
  return isOwnerWith(userId, OWNER_ID);
}

describe('owner notification target versus the gateway owner check', () => {
  it('control: an allowlist holding only the owner resolves to the owner', () => {
    const res = resolveOwnerTarget({ allowlistSenderIds: ['111'] });
    expect(res.target).toBe('111');
    expect(isOwnerPerGateway(res.target!)).toBe(true);
  });

  it('control: the identity check calls 222 a non-owner when the owner id is 111', () => {
    expect(isOwnerPerGateway('111')).toBe(true);
    expect(isOwnerPerGateway('222')).toBe(false);
  });

  it('never resolves to a user the identity check calls a non-owner', () => {
    const res = resolveOwnerTarget({ ownerId: OWNER_ID, allowlistSenderIds: ['222'] });
    expect(res.target).toBeDefined();
    expect(isOwnerPerGateway(res.target!)).toBe(true);
  });

  it('legacy mode: without an owner id the sole allowlist entry stays the owner', () => {
    const res = resolveOwnerTarget({ allowlistSenderIds: ['222'] });
    expect(res.target).toBe('222');
    expect(isOwnerWith(res.target!, undefined)).toBe(true);
  });

  it('a malformed owner id yields no target and never falls back to the allowlist', () => {
    for (const bad of ['abc', '12 3', '-5', '1.5', 0, -7, 1.5]) {
      for (const list of [['222'], ['111', '222'], []]) {
        const res = resolveOwnerTarget({ ownerId: bad as string, allowlistSenderIds: list });
        expect(res.target, `owner id ${JSON.stringify(bad)}`).toBeUndefined();
        expect(res.reason).toBe('invalid-owner-id');
      }
    }
  });

  it('an unset owner id keeps the legacy sole-allowlist fallback', () => {
    for (const unset of [undefined, null, '', '  ']) {
      expect(resolveOwnerTarget({ ownerId: unset, allowlistSenderIds: ['222'] }).target).toBe('222');
    }
  });

  it('never targets a non-owner, whatever the owner id is', () => {
    for (const id of [OWNER_ID, 'abc', '-5', 0, undefined, null, '']) {
      for (const list of [['222'], ['111', '222'], []]) {
        const res = resolveOwnerTarget({ ownerId: id as string, allowlistSenderIds: list });
        if (res.target !== undefined) expect(isOwnerWith(res.target, id as string)).toBe(true);
      }
    }
  });

  it('prefers the owner id over the allowlist entries', () => {
    const res = resolveOwnerTarget({ ownerId: OWNER_ID, allowlistSenderIds: ['111', '222'] });
    expect(res.target).toBe('111');
  });

  it('an explicit configured target and owner chat id still win over a malformed owner id', () => {
    expect(resolveOwnerTarget({ configuredTarget: '333', ownerId: 'abc', allowlistSenderIds: ['222'] }).target).toBe('333');
    expect(resolveOwnerTarget({ ownerChatId: '444', ownerId: 'abc', allowlistSenderIds: ['222'] }).target).toBe('444');
  });

  it('an explicit configured target and owner chat id still win over the owner id', () => {
    expect(
      resolveOwnerTarget({ configuredTarget: '333', ownerChatId: '444', ownerId: OWNER_ID, allowlistSenderIds: [] })
        .target,
    ).toBe('333');
    expect(
      resolveOwnerTarget({ ownerChatId: '444', ownerId: OWNER_ID, allowlistSenderIds: ['222'] }).target,
    ).toBe('444');
  });
});
