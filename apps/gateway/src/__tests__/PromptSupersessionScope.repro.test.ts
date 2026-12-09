/**
 * Repro: the default system prompt promises supersession for EVERY correction.
 *
 * The prompt says that when the user corrects or updates a fact, the memory
 * system revises the old belief automatically, and it forbids `memory_retract`
 * for corrections. The engine only replaces an old value when the predicate is
 * functional (`owl:FunctionalProperty`); for a multi-valued predicate such as
 * `worksAt`, "Company A was wrong, it is Company B" leaves the old value next
 * to the new one, and the prompt has told the model not to retract it.
 *
 * Correct behaviour, asserted here as narrowly as the prompt text allows: the
 * prompt must not give the blanket order "do NOT call memory_retract for
 * corrections" while it is silent about multi-valued predicates. It passes if
 * the prompt EITHER limits the automatic replacement to single-valued
 * (functional) properties OR tells the model to retract the wrong value of a
 * multi-valued property. Both are accepted through a keyword match on the
 * words the fix would have to use (`single-valued`, `functional`,
 * `multi-valued`, `several values`); the match is deliberately loose about
 * wording but tight about the topic. The sentence checks run on the prompt
 * text only; nothing about the engine is stubbed.
 *
 * Marked `it.fails` while the defect is there. The control (plain `it`) pins
 * the blanket promise that makes the defect real, so it flips loudly if the
 * wording changes without the scope being fixed.
 */
import { describe, it, expect } from 'vitest';
import { DEFAULT_SYSTEM_PROMPT } from '../defaultSystemPrompt.js';

describe('DEFAULT_SYSTEM_PROMPT supersession scope', () => {
  it('control: the prompt promises automatic supersession for corrections', () => {
    expect(DEFAULT_SYSTEM_PROMPT).toMatch(/revises the old belief automatically \(supersession\)/);
    expect(DEFAULT_SYSTEM_PROMPT).toMatch(/do NOT call memory_retract for\s+corrections/);
  });

  it.fails('does not forbid memory_retract for corrections of multi-valued properties', () => {
    const forbidsRetractForCorrections = /do NOT call memory_retract for\s+corrections/.test(DEFAULT_SYSTEM_PROMPT);
    const limitsScope = /(single-valued|functional)/i.test(DEFAULT_SYSTEM_PROMPT);
    const sendsMultiValuedToRetract =
      /(multi-valued|several values|more than one value)[^.]*memory_retract|memory_retract[^.]*(multi-valued|several values|more than one value)/i
        .test(DEFAULT_SYSTEM_PROMPT);
    // Either the blanket ban is gone, or it is scoped, or multi-valued corrections are routed to retract.
    expect(!forbidsRetractForCorrections || limitsScope || sendsMultiValuedToRetract).toBe(true);
  });
});
