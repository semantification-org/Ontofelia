/**
 * Privacy routing: a non-owner's facts never reach the shared worldview,
 * whatever the model-chosen `sourceKind` says. Real round-trips on the embedded
 * OxigraphAdapter.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createOxigraphTestAdapter, type OxigraphTestAdapter } from './helpers/oxigraphTestAdapter.js';
import { KnowledgeEngine } from '../KnowledgeEngine.js';
import { SemanticIngestionService } from '../ingestion/SemanticIngestionService.js';
import { EpisodicMemory } from '../cognitive/EpisodicMemory.js';
import { EpisodicConsolidation } from '../cognitive/EpisodicConsolidation.js';
import type { FactInput } from '../types.js';

const AGENT = 'ontofelia';
const ALICE_GRAPH = `urn:${AGENT}:user:alice`;
const OWNER_GRAPH = `urn:${AGENT}:user:boss`;
const WORLDVIEW = `urn:${AGENT}:worldview`;
const CLAIMS = `urn:${AGENT}:claims`;

const aliceCtx = { agentId: AGENT, userId: 'alice', sessionId: 's-a', isOwner: false };
const ownerCtx = { agentId: AGENT, userId: 'boss', sessionId: 's-o', isOwner: true };

type Kind = FactInput['sourceKind'];
const KINDS: Kind[] = ['user', 'agent', 'tool', undefined];

let store: OxigraphTestAdapter;
let engine: KnowledgeEngine;

beforeEach(async () => {
  store = createOxigraphTestAdapter();
  await store.initialize({
    backend: 'oxigraph', type: 'embedded',
    dataDir: mkdtempSync(join(tmpdir(), 'nonowner-routing-')), port: 0, endpoint: '',
  } as never);
  engine = new KnowledgeEngine(store as never);
});

function selfFact(kind: Kind): FactInput {
  return { subject: 'user', predicate: 'hasDiagnosis', object: `Secret-${kind ?? 'none'}`,
    objectType: 'literal', ...(kind ? { sourceKind: kind } : {}) };
}

function anna(object: string, kind: Kind): FactInput {
  return { subject: 'Anna', subjectType: 'Person', predicate: 'livesIn', object,
    objectType: 'literal', ...(kind ? { sourceKind: kind } : {}) };
}

async function inGraph(graph: string, o: string): Promise<boolean> {
  return store.ask(`ASK { GRAPH <${graph}> { ?s ?p "${o}" } }`);
}

describe('non-owner self-facts stay private, whatever the sourceKind', () => {
  for (const kind of KINDS) {
    it(`sourceKind ${kind}: lands in the user graph, not the worldview`, async () => {
      const res = await engine.storeFact(selfFact(kind), aliceCtx);
      expect(res.success).toBe(true);
      const o = `Secret-${kind ?? 'none'}`;
      expect(await inGraph(ALICE_GRAPH, o)).toBe(true);
      expect(await inGraph(WORLDVIEW, o)).toBe(false);
      expect(await store.ask(
        `ASK { GRAPH <${CLAIMS}> { ?c <urn:shared:ontology#claimObject> "${o}" ;
           <urn:shared:ontology#assertedInGraph> <${ALICE_GRAPH}> } }`)).toBe(true);
    });
  }

  it('Bob sees none of them, Alice sees all', async () => {
    for (const kind of KINDS) await engine.storeFact(selfFact(kind), aliceCtx);
    const bob = await engine.getRecentFacts(AGENT, 50, 'bob');
    const alice = await engine.getRecentFacts(AGENT, 50, 'alice');
    for (const kind of KINDS) {
      const o = `Secret-${kind ?? 'none'}`;
      expect(bob).not.toContain(o);
      expect(alice).toContain(o);
    }
  });
});

describe('non-owner: no source opens a path into the worldview', () => {
  for (const kind of KINDS) {
    it(`third-party fact with sourceKind ${kind} goes to Alice's graph`, async () => {
      const res = await engine.storeFact(
        { subject: 'Anna', subjectType: 'Person', predicate: 'livesIn', object: 'Cologne',
          objectType: 'literal', ...(kind ? { sourceKind: kind } : {}) },
        aliceCtx,
      );
      expect(res.success).toBe(true);
      expect(await inGraph(ALICE_GRAPH, 'Cologne')).toBe(true);
      expect(await inGraph(WORLDVIEW, 'Cologne')).toBe(false);
      expect(await engine.getRecentFacts(AGENT, 50, 'bob')).not.toContain('Cologne');
      expect(await engine.getRecentFacts(AGENT, 50, 'alice')).toContain('Cologne');
    });
  }

  it('previewFacts and isDuplicate follow the same routing', async () => {
    const fact: FactInput = { subject: 'Anna', subjectType: 'Person', predicate: 'livesIn',
      object: 'Cologne', objectType: 'literal', sourceKind: 'agent' };
    const [before] = await engine.previewFacts([fact], aliceCtx);
    expect(before.targetGraph).toBe(ALICE_GRAPH);
    expect(before.duplicate).toBe(false);
    await engine.storeFact(fact, aliceCtx);
    const [after] = await engine.previewFacts([fact], aliceCtx);
    expect(after.targetGraph).toBe(ALICE_GRAPH);
    expect(after.duplicate).toBe(true);
  });

  it('a later conflicting agent fact supersedes only inside Alice\'s graph', async () => {
    const f = (o: string): FactInput => ({ subject: 'user', predicate: 'livesIn', object: o,
      objectType: 'literal', sourceKind: 'agent' });
    await engine.storeFact(f('Cologne'), aliceCtx);
    await engine.storeFact(f('Berlin'), aliceCtx);
    expect(await inGraph(ALICE_GRAPH, 'Berlin')).toBe(true);
    expect(await inGraph(WORLDVIEW, 'Berlin')).toBe(false);
  });
});

describe('non-owner: cannot replace what the owner or another guest said', () => {
  const LIVES = `urn:${AGENT}:core#livesIn`;
  const status = async (o: string) => ((await store.query(
    `SELECT ?s WHERE { GRAPH <${CLAIMS}> { ?c <urn:shared:ontology#claimObject> "${o}" ;
       <urn:shared:ontology#status> ?s } }`)).bindings ?? []).map((b) => b.s.value);

  beforeEach(async () => {
    await store.update(`INSERT DATA { GRAPH <urn:shared:ontology> {
      <${LIVES}> a <http://www.w3.org/2002/07/owl#FunctionalProperty> . } }`);
  });

  for (const kind of KINDS) {
    it(`sourceKind ${kind}: the owner's value and another guest's value both stand`, async () => {
      await engine.storeFact(anna('Berlin', 'user'), ownerCtx);
      await engine.storeFact(anna('Rome', kind), { ...aliceCtx, userId: 'carol' });
      await engine.storeFact(anna('Paris', kind), aliceCtx);

      expect(await inGraph(WORLDVIEW, 'Berlin')).toBe(true);
      expect(await status('Berlin')).toEqual(['accepted']);
      expect(await status('Rome')).toEqual(['accepted']);
      const [owner, carol, alice] = await Promise.all(
        ['boss', 'carol', 'alice'].map((u) => engine.getRecentFacts(AGENT, 50, u)));
      expect(owner).toContain('Berlin');
      expect(owner).not.toMatch(/Rome|Paris/);
      expect(carol).toMatch(/Rome/);
      expect(carol).not.toContain('Paris');
      expect(alice).toContain('Paris');
      expect(alice).not.toContain('Rome');
    });
  }

  it('control: the owner still replaces their own value', async () => {
    await engine.storeFact(anna('Berlin', 'user'), ownerCtx);
    await engine.storeFact(anna('Paris', 'user'), ownerCtx);
    expect(await status('Berlin')).toEqual(['superseded']);
    expect(await inGraph(WORLDVIEW, 'Paris')).toBe(true);
  });
});

describe('non-owner without a private graph is refused, nothing is written', () => {
  for (const kind of KINDS) {
    it(`sourceKind ${kind}: no userId`, async () => {
      await expect(engine.storeFact(anna('Cologne', kind), { agentId: AGENT, sessionId: 's', isOwner: false }))
        .rejects.toThrow(/needs a user id/);
      expect(await store.ask('ASK { GRAPH ?g { ?s ?p "Cologne" } }')).toBe(false);
    });

    it(`sourceKind ${kind}: a guest whose id is the owner's key`, async () => {
      await expect(engine.storeFact(selfFact(kind), { ...aliceCtx, userId: 'owner' }))
        .rejects.toThrow(/reserved user id/);
      expect(await store.ask(`ASK { GRAPH ?g { ?s ?p "Secret-${kind ?? 'none'}" } }`)).toBe(false);
    });
  }
});

describe('non-owner: ingestion and consolidation stay private', () => {
  const parsed = {
    facts: [{ kind: 'fact', subject: 'Anna', subjectType: 'Person', predicate: 'worksAt', object: 'Acme',
      objectType: 'literal', confidence: 'high', sourceSpan: 'Anna works at Acme' }],
    proposals: [], entities: [], meta: { skipped: false },
  } as never;

  it('parser facts reach only the guest; a repeated fact is consolidated into the guest\'s graph only', async () => {
    const svc = new SemanticIngestionService(engine);
    const em = new EpisodicMemory(store as never, AGENT);
    for (let i = 0; i < 3; i++) {
      const r = await svc.ingest(parsed, { ...aliceCtx, sessionId: `s${i}`, recordReassertion: true });
      const claims = [...r.claimUris, ...r.reassertedClaims.map((c) => c.claimUri)];
      expect(claims).toHaveLength(1);
      await em.append({ episodeType: 'message-received', forUser: 'alice', factGraph: ALICE_GRAPH,
        sessionId: `s${i}`, occurredAt: new Date(Date.parse('2026-09-01T10:00:00Z') + i * 86_400_000), hasClaim: claims });
    }
    const report = await new EpisodicConsolidation(store as never, AGENT, engine).run();
    expect(report.qualified).toBe(1);
    expect(await inGraph(ALICE_GRAPH, 'Acme')).toBe(true);
    expect(await inGraph(WORLDVIEW, 'Acme')).toBe(false);
    expect(await engine.getRecentFacts(AGENT, 50, 'bob')).not.toContain('Acme');
  });

  it('memory_store facts said to be from the user are consolidated into the guest\'s graph only', async () => {
    const em = new EpisodicMemory(store as never, AGENT);
    for (let i = 0; i < 3; i++) {
      const r = await engine.storeFact(anna('Cologne', 'user'), { ...aliceCtx, sessionId: `s${i}`, recordReassertion: true });
      await em.append({ episodeType: 'message-received', forUser: 'alice', factGraph: ALICE_GRAPH,
        sessionId: `s${i}`, occurredAt: new Date(Date.parse('2026-09-01T10:00:00Z') + i * 86_400_000),
        hasClaim: [(r.claimUri ?? r.reassertedClaimUri)!] });
    }
    const report = await new EpisodicConsolidation(store as never, AGENT, engine).run();
    expect(report.qualified).toBe(1);
    expect(await inGraph(ALICE_GRAPH, 'Cologne')).toBe(true);
    expect(await inGraph(WORLDVIEW, 'Cologne')).toBe(false);
  });
});

describe('unchanged behaviour (asserted so the change stays deliberate)', () => {
  it('owner: an agent-sourced world fact still goes to the worldview', async () => {
    await engine.storeFact(
      { subject: 'Anna', subjectType: 'Person', predicate: 'livesIn', object: 'Cologne',
        objectType: 'literal', sourceKind: 'agent' }, ownerCtx);
    expect(await inGraph(WORLDVIEW, 'Cologne')).toBe(true);
    expect(await inGraph(OWNER_GRAPH, 'Cologne')).toBe(false);
  });

  it('owner: a self-fact still goes to the owner\'s user graph', async () => {
    for (const kind of ['agent', 'user'] as Kind[]) {
      await engine.storeFact(
        { ...selfFact(kind) }, ownerCtx);
      expect(await inGraph(OWNER_GRAPH, `Secret-${kind}`)).toBe(true);
      expect(await inGraph(WORLDVIEW, `Secret-${kind}`)).toBe(false);
    }
  });

  it('owner: a sourceKind user third-party fact goes to the worldview, visible to a guest', async () => {
    await engine.storeFact(anna('Cologne', 'user'), ownerCtx);
    expect(await inGraph(WORLDVIEW, 'Cologne')).toBe(true);
    expect(await engine.getRecentFacts(AGENT, 50, 'bob')).toContain('Cologne');
  });

  it('owner rights without a userId (vault import): the fact goes to the worldview', async () => {
    await engine.storeFact(anna('Cologne', 'tool'), { agentId: AGENT, sessionId: 's', isOwner: true });
    expect(await inGraph(WORLDVIEW, 'Cologne')).toBe(true);
  });
});
