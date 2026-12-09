/**
 * Regression guard: a failing lookup of the consolidated copy in `memory_retract`
 * must not be reported as a plain success.
 *
 * Before deleting, the tool asks the triple store whether the sender's own user
 * graph holds a consolidated copy of the fact (an ASK query). A store ERROR in
 * that lookup is not the same as "no copy exists": the base delete still runs,
 * but the cascade (deleting the copy and rebuilding the user graph) cannot, so
 * the result must say that the copy could not be checked and that retracting
 * again retries it. `ask -> false` keeps the plain success text.
 *
 * Only the triple store is replaced by a recording stub.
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

  it('does not report a plain success when the lookup of the copy failed', async () => {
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

  it('ask -> false gives the plain success text and no user-graph update', async () => {
    const rebuild = spyRebuild();
    const { store, updates } = stubStore(async () => false);
    const res = await new MemoryRetractTool(store).execute(INPUT, ctx);
    expect(res.success).toBe(true);
    expect(String(res.output)).not.toMatch(/could not be checked|retract again/i);
    expect(res.auditEntry.output).toBe('Fact and provenance hard-deleted');
    expect(updates.some(u => u.includes(`GRAPH <${USER_GRAPH}>`))).toBe(false);
    expect(rebuild.mock.calls.map(c => c[1])).not.toContain(USER_GRAPH);
  });
});
