import { describe, it, expect, beforeEach } from 'vitest';
import { OxigraphAdapter, GraphRegistry, GraphUriResolver } from '@ontofelia/semantic-memory';
import type { TriplestoreAdapter } from '@ontofelia/core';
import { GoalStack } from '../cognitive/GoalStack.js';
import { Metacognition } from '../cognitive/Metacognition.js';

// Reproduction of a reported defect: the long-term goal that the cross-cycle scan
// pushes for a chronic impasse carries no update time, while the goal stack's read
// requires one, so the goal never shows up in the goal stack's listing.

const AGENT = 'ontofelia';
const COGT = 'urn:shared:ontology#cog/';
const WIDE = { since: new Date('2000-01-01T00:00:00Z'), until: new Date('2100-01-01T00:00:00Z') };
const LONGTERM = GraphUriResolver.getCogGoalsLongtermGraph(AGENT);

async function makeStore(): Promise<TriplestoreAdapter> {
  const store = new OxigraphAdapter();
  await store.initialize({
    backend: 'oxigraph',
    type: 'embedded',
    dataDir: `/tmp/repro-d4-${process.pid}-${Math.random().toString(16).slice(2)}`,
    port: 0,
    endpoint: '',
  });
  return store;
}

describe('long-term goal of a chronic impasse and the goal stack listing', () => {
  let store: TriplestoreAdapter;
  let registry: GraphRegistry;
  let alice: GoalStack;

  beforeEach(async () => {
    store = await makeStore();
    registry = GraphRegistry.create([AGENT]);
    // The viewer the cycle uses for a non-owner sender.
    alice = new GoalStack(store, registry, AGENT, 'd4-session', undefined, { userId: 'alice', isOwner: false });
  });

  const labels = async (gs: GoalStack) => ({
    active: (await gs.active()).map((g) => g.goalLabel),
    list: (await gs.list()).map((g) => g.goalLabel),
  });

  it('control: a long-term goal pushed through the goal stack itself is listed', async () => {
    const uri = await alice.push({
      goalType: `${COGT}AnswerQuestion`, goalLabel: 'Control long-term goal', priority: 0.4, longTerm: true,
    });
    await alice.promoteToLongterm(uri);
    // It now lives in the same graph the scan writes to.
    const raw = await store.query(`SELECT ?g WHERE { GRAPH <${LONGTERM}> { <${uri}> a <${COGT}Goal> } }`);
    expect((raw.bindings ?? []).length).toBe(1);
    const seen = await labels(alice);
    expect(seen.active).toContain('Control long-term goal');
    expect(seen.list).toContain('Control long-term goal');
  });

  it.fails('the long-term goal pushed for a chronic impasse is returned by the goal stack listing', async () => {
    const meta = new Metacognition(store, AGENT);
    for (let i = 0; i < 3; i++) {
      await meta.flagImpasse({
        kind: 'tool-error', flaggedInPhase: `urn:${AGENT}:cog:cycle:c1_4`, context: `e${i}`,
        occurredAt: new Date(`2026-10-1${i}T10:00:00Z`), forUser: 'alice',
      });
    }
    const scan = await meta.crossCycleScan(WIDE, { forUser: 'alice' });
    expect(scan).toMatchObject({ chronicImpassesRaised: 1, longtermGoalsCreated: 1 });

    // The goal exists in the long-term graph, stamped for alice (so any miss is the read, not the write).
    const raw = await store.query(
      `SELECT ?g ?label ?u WHERE { GRAPH <${LONGTERM}> { ?g a <${COGT}Goal> ; <${COGT}goalLabel> ?label ; <${COGT}forUser> ?u } }`,
    );
    const rows = raw.bindings ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0].u.value).toBe('alice');
    const label = rows[0].label.value;

    const seen = await labels(alice);
    expect.soft(seen.active, 'active goals seen by the user').toContain(label);
    expect.soft(seen.list, 'all goals seen by the user').toContain(label);
    expect.soft((await new GoalStack(store, registry, AGENT, 'd4-session').list()).map((g) => g.goalLabel), 'unscoped listing').toContain(label);
  });
});
