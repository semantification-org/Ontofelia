/**
 * Repro: a failing cascade lookup in `memory_retract` is reported as success.
 *
 * Before deleting, the tool asks the triple store whether the sender's own
 * user graph holds a consolidated copy of the fact (an ASK query). That lookup
 * sits inside a blanket `catch`, so a store ERROR is treated like "no copy
 * exists": the cascade (deleting the copy and rebuilding the user graph) is
 * skipped and the tool still answers `success: true` with the plain
 * "Hard-deleted ... and its provenance" text, without saying that part of the
 * clean-up did not run.
 *
 * Correct behaviour asserted here: when the lookup fails, the result is either
 * a failed result (`success: false`) or a success whose text says the cascade
 * did not run. `ToolResult` has no "incomplete" flag, so a flagged success can
 * only say so in `output` or `error`; the test accepts both forms.
 *
 * Marked `it.fails` while the defect is there. The control (plain `it`) uses
 * `ask -> true` and shows that the copy deletion and the user-graph rebuild do
 * run, so the harness would notice the cascade. Only the triple store is
 * replaced by a recording stub, as the finding did.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { TriplestoreAdapter } from '@ontofelia/core';
import { KnowledgeEngine } from '@ontofelia/semantic-memory';
import { MemoryRetractTool } from '../memory_retract.js';

const ctx = {
  agentId: 'ontofelia',
  sessionId: 's1',
  workspacePath: '/',
  channelType: 'cli' as const,
  senderId: 'alice',
  isOwner: false,
};
const USER_GRAPH = 'urn:ontofelia:user:alice';
const INPUT = {
  subject: 'urn:ontofelia:entity:Alice',
  predicate: 'urn:ontofelia:core#worksAt',
  object: 'Company A',
};

function stubStore(ask: () => Promise<boolean>): { store: TriplestoreAdapter; updates: string[] } {
  const updates: string[] = [];
  const store = {
    ask: vi.fn().mockImplementation(ask),
    update: vi.fn().mockImplementation(async (q: string) => { updates.push(q); }),
    query: vi.fn().mockResolvedValue({ type: 'bindings', bindings: [] }),
  } as unknown as TriplestoreAdapter;
  return { store, updates };
}

/** Records which graphs `rebuildInferredGraphFor` is asked to rebuild (no reasoner is configured here). */
function spyRebuild() {
  return vi.spyOn(KnowledgeEngine.prototype, 'rebuildInferredGraphFor').mockResolvedValue(0);
}

describe('memory_retract cascade lookup', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('control: ask -> true deletes the consolidated copy and rebuilds the user graph', async () => {
    const rebuild = spyRebuild();
    const { store, updates } = stubStore(async () => true);
    const res = await new MemoryRetractTool(store).execute(INPUT, ctx);
    expect(res.success).toBe(true);
    // The copy is deleted in the user graph, and that graph's inferred graph is recomputed.
    expect(updates.some(u => u.includes(`GRAPH <${USER_GRAPH}>`) && /DELETE/.test(u))).toBe(true);
    expect(rebuild.mock.calls.map(c => c[1])).toContain(USER_GRAPH);
  });

  it.fails('does not report a plain success when the lookup of the copy failed', async () => {
    const rebuild = spyRebuild();
    const { store, updates } = stubStore(async () => { throw new Error('store unavailable'); });
    const res = await new MemoryRetractTool(store).execute(INPUT, ctx);
    // Not vacuous: the base delete ran, the cascade into the user graph did not.
    expect(updates.length).toBeGreaterThan(0);
    expect(updates.some(u => u.includes(`GRAPH <${USER_GRAPH}>`))).toBe(false);
    expect(rebuild.mock.calls.map(c => c[1])).not.toContain(USER_GRAPH);
    const text = `${JSON.stringify(res.output)} ${res.error ?? ''}`;
    expect(!res.success || /cascade|incomplete|consolidated copy|could not|not checked|not run/i.test(text)).toBe(true);
  });
});
