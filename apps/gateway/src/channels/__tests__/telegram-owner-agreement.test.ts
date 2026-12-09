import { describe, it, expect } from 'vitest';
import { getDefaultConfig } from '@ontofelia/config';
import { resolveTelegramSender } from '@ontofelia/channels';
import { telegramOwnerWarning } from '../telegram.js';

// The sender resolver and the start-up warning must agree on what "owner id
// not set" means: the legacy warning is shown exactly when the resolver runs
// in legacy mode (every approved sender is the owner).
const cases: Array<{ label: string; value: unknown; legacy: boolean; fixed: boolean }> = [
  { label: 'undefined', value: undefined, legacy: true, fixed: true },
  { label: 'null', value: null, legacy: true, fixed: false },
  { label: 'empty string', value: '', legacy: true, fixed: false },
  { label: 'spaces', value: '  ', legacy: true, fixed: false },
  { label: 'tab and newline', value: '\t\n', legacy: true, fixed: false },
  { label: 'malformed string', value: 'abc', legacy: false, fixed: true },
  { label: 'valid number', value: 123456789, legacy: false, fixed: true },
  { label: 'valid digit string', value: '123456789', legacy: false, fixed: true },
];

describe('the resolver and the start-up warning agree on an unset owner id', () => {
  for (const c of cases) {
    const run = () => {
      const config = getDefaultConfig();
      config.channels.telegram = { enabled: true, allowedChats: [], ownerId: c.value as string };
      const sender = resolveTelegramSender('42', undefined, c.value as string);
      const inLegacyMode = sender?.isOwner === true;
      expect(inLegacyMode).toBe(c.legacy);
      expect(telegramOwnerWarning(config) !== undefined).toBe(inLegacyMode);
    };
    (c.fixed ? it : it.fails)(`${c.label}: warning present exactly in legacy mode`, run);
  }

  it('a malformed id does not get the legacy warning text', () => {
    const config = getDefaultConfig();
    config.channels.telegram = { enabled: true, allowedChats: [], ownerId: 'abc' };
    expect(telegramOwnerWarning(config)).toBeUndefined();
  });
});
