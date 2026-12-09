import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OxigraphAdapter, GraphRegistry, GraphUriResolver } from '@ontofelia/semantic-memory';
import type { TriplestoreAdapter } from '@ontofelia/core';
import { GoalStack } from '../cognitive/GoalStack.js';
import { Metacognition } from '../cognitive/Metacognition.js';

// Regression guard: the long-term goal that the cross-cycle scan pushes for a chronic
// impasse must show up in the goal stack's listing. It once carried no update time
// while the goal stack's read required one, so it never appeared. The writer now
// shares the goal stack's own triples, and the read falls back to the creation time
// for goals already stored without an update time.

const AGENT = 'ontofelia';
const COGT = 'urn:shared:ontology#cog/';
const WIDE = { since: new Date('2000-01-01T00:00:00Z'), until: new Date('2100-01-01T00:00:00Z') };
const LONGTERM = GraphUriResolver.getCogGoalsLongtermGraph(AGENT);

const dirs: string[] = [];

async function makeStore(): Promise<TriplestoreAdapter> {
  const dataDir = await mkdtemp(join(tmpdir(), 'longterm-goal-'));
  dirs.push(dataDir);
  const store = new OxigraphAdapter();
  await store.initialize({
    backend: 'oxigraph',
    type: 'embedded',
    dataDir,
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

  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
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

  it('the long-term goal pushed for a chronic impasse is returned by the goal stack listing', async () => {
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

  // A goal written the way the old writer did: no update time.
  const rawLegacy = (id: string, label: string, createdAt: string, priority = '0.4') =>
    store.update(`INSERT DATA { GRAPH <${LONGTERM}> {
      <urn:${AGENT}:cog:goal:${id}> a <${COGT}Goal> ;
        <${COGT}goalId> "${id}" ;
        <${COGT}goalType> <${COGT}ResolveChronicImpasse> ;
        <${COGT}goalLabel> "${label}" ;
        <${COGT}goalStatus> "active" ;
        <${COGT}priority> "${priority}"^^<http://www.w3.org/2001/XMLSchema#decimal> ;
        <${COGT}longTerm> "true"^^<http://www.w3.org/2001/XMLSchema#boolean> ;
        <${COGT}createdAt> "${createdAt}"^^<http://www.w3.org/2001/XMLSchema#dateTime> ;
        <${COGT}forUser> "alice" .
    } }`);

  it('a stored goal without an update time is listed, with the creation time as its update time', async () => {
    await rawLegacy('legacy_1', 'Legacy goal', '2026-10-10T10:00:00Z');
    const goals = await alice.list();
    const g = goals.find((x) => x.goalLabel === 'Legacy goal');
    expect(g).toBeDefined();
    expect(g!.updatedAt).toBe(g!.createdAt);
    expect((await alice.active()).map((x) => x.goalLabel)).toContain('Legacy goal');
  });

  it('goals with and without an update time sort by priority, then by recency', async () => {
    await rawLegacy('old_1', 'Old legacy', '2026-10-01T10:00:00.5Z');
    await rawLegacy('old_2', 'Newer legacy', '2026-10-05T10:00:00Z');
    const pushed = await alice.push(
      { goalType: `${COGT}AnswerQuestion`, goalLabel: 'Fresh pushed', priority: 0.4, longTerm: true },
      new Date('2026-10-03T10:00:00Z'),
    );
    await alice.promoteToLongterm(pushed);
    await rawLegacy('top_1', 'High priority legacy', '2026-09-01T10:00:00Z', '0.9');
    expect((await alice.active()).map((g) => g.goalLabel)).toEqual([
      'High priority legacy',
      'Newer legacy',
      'Fresh pushed',
      'Old legacy',
    ]);
    expect((await alice.list()).map((g) => g.goalLabel)).toEqual([
      'Newer legacy',
      'Fresh pushed',
      'Old legacy',
      'High priority legacy',
    ]);
  });

  it('a chronic-impasse goal has no mandate and is never initiative-eligible', async () => {
    const meta = new Metacognition(store, AGENT);
    for (let i = 0; i < 3; i++) {
      await meta.flagImpasse({
        kind: 'tool-error', flaggedInPhase: `urn:${AGENT}:cog:cycle:c1_4`, context: `e${i}`,
        occurredAt: new Date(`2026-10-1${i}T10:00:00Z`), forUser: 'alice',
      });
    }
    await meta.crossCycleScan(WIDE, { forUser: 'alice' });
    const owner = new GoalStack(store, registry, AGENT, 'd4-session');
    const chronic = (await owner.list()).filter((g) => g.goalType === `${COGT}ResolveChronicImpasse`);
    expect(chronic).toHaveLength(1);
    expect(chronic[0].mandatedBy).toBeUndefined();
    expect(chronic[0].wakeAt).toBeUndefined();
    expect(await owner.wakingGoals()).toEqual([]);
    expect(await owner.dueWakes(new Date('2100-01-01T00:00:00Z'))).toEqual([]);
  });
});
