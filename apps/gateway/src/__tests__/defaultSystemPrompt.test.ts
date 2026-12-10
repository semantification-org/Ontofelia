import { describe, it, expect } from 'vitest';
import { DEFAULT_SYSTEM_PROMPT } from '../defaultSystemPrompt.js';

describe('DEFAULT_SYSTEM_PROMPT', () => {
  it('keeps the FORGET/DELETE rule', () => {
    expect(DEFAULT_SYSTEM_PROMPT).toMatch(/FORGET or DELETE/);
    expect(DEFAULT_SYSTEM_PROMPT).toMatch(/MUST call memory_retract/);
  });

  it('promises automatic supersession only for single-valued properties', () => {
    expect(DEFAULT_SYSTEM_PROMPT).toMatch(/CORRECTS or UPDATES/);
    expect(DEFAULT_SYSTEM_PROMPT).toMatch(/single-valued \(functional\) property/);
    expect(DEFAULT_SYSTEM_PROMPT).toMatch(/supersession/);
    expect(DEFAULT_SYSTEM_PROMPT).toMatch(/do NOT call memory_retract for it/);
  });

  it('routes multi-valued corrections to memory_retract with the wrong object', () => {
    expect(DEFAULT_SYSTEM_PROMPT).toMatch(/multi-valued property[\s\S]{0,160}memory_retract with the subject, the predicate AND the wrong `object`/);
    expect(DEFAULT_SYSTEM_PROMPT).toMatch(/never without `object`/);
  });
});
