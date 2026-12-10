/**
 * Regression guard: the default system prompt must not promise supersession
 * for every correction.
 *
 * The engine only replaces an old value automatically when the predicate is
 * functional (`owl:FunctionalProperty`). For a multi-valued predicate such as
 * `worksAt`, a corrected value would stay next to the new one. The prompt
 * therefore promises automatic supersession only for single-valued
 * (functional) properties and, for a multi-valued property, tells the model to
 * store the new fact and call `memory_retract` with subject, predicate and the
 * wrong `object`. The checks run on the prompt text only.
 */
import { describe, it, expect } from 'vitest';
import { DEFAULT_SYSTEM_PROMPT } from '../defaultSystemPrompt.js';

describe('DEFAULT_SYSTEM_PROMPT supersession scope', () => {
  it('control: supersession is promised for single-valued (functional) properties', () => {
    expect(DEFAULT_SYSTEM_PROMPT).toMatch(/single-valued \(functional\) property[^.]*\(supersession\)/);
    expect(DEFAULT_SYSTEM_PROMPT).toMatch(/do NOT call memory_retract for it/);
  });

  it('does not forbid memory_retract for corrections of multi-valued properties', () => {
    expect(DEFAULT_SYSTEM_PROMPT).not.toMatch(/do NOT call memory_retract for\s+corrections/);
    expect(DEFAULT_SYSTEM_PROMPT).toMatch(/multi-valued property[\s\S]{0,160}memory_retract/i);
  });

  it('names the wrong object in the retract instruction', () => {
    expect(DEFAULT_SYSTEM_PROMPT).toMatch(/memory_retract with the subject, the predicate AND the wrong `object`/);
  });
});
