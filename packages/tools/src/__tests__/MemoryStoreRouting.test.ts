/**
 * memory_store: the model-chosen `source` argument must never route a
 * non-owner's fact into the shared worldview.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ToolContext } from '@ontofelia/core';
import { OxigraphAdapter, KnowledgeEngine } from '@ontofelia/semantic-memory';
import { MemoryStoreTool } from '../memory/memory_store.js';
import { MemoryRetractTool } from '../memory/memory_retract.js';

const AGENT = 'ontofelia';
const ALICE_GRAPH = `urn:${AGENT}:user:alice`;
const WORLDVIEW = `urn:${AGENT}:worldview`;

let store: OxigraphAdapter;
let engine: KnowledgeEngine;
let tool: MemoryStoreTool;

function ctx(senderId: string, isOwner: boolean): ToolContext {
  return { agentId: AGENT, sessionId: 's', workspacePath: '/tmp', channelType: 'cli',
    senderId, isOwner } as unknown as ToolContext;
}

async function inGraph(graph: string, o: string): Promise<boolean> {
  return store.ask(`ASK { GRAPH <${graph}> { ?s ?p "${o}" } }`);
}

beforeEach(async () => {
  store = new OxigraphAdapter();
  await store.initialize({ backend: 'oxigraph', type: 'embedded',
    dataDir: mkdtempSync(join(tmpdir(), 'store-routing-')), port: 0, endpoint: '' } as never);
  engine = new KnowledgeEngine(store as never);
  tool = new MemoryStoreTool(engine);
});

describe('memory_store as a non-owner', () => {
  for (const source of [undefined, 'agent', 'tool', 'user']) {
    it(`source ${source ?? 'omitted'}: self-fact and third-party fact stay out of the worldview`, async () => {
      const tag = source ?? 'omitted';
      const self = await tool.execute(
        { subject: 'user', subjectType: 'Person', predicate: 'hasDiagnosis',
          object: `Secret-${tag}`, objectType: 'literal', ...(source ? { source } : {}) },
        ctx('alice', false));
      const other = await tool.execute(
        { subject: 'Anna', subjectType: 'Person', predicate: 'livesIn',
          object: `City-${tag}`, objectType: 'literal', ...(source ? { source } : {}) },
        ctx('alice', false));
      expect(self.success).toBe(true);
      expect(other.success).toBe(true);
      expect(await inGraph(ALICE_GRAPH, `Secret-${tag}`)).toBe(true);
      expect(await inGraph(ALICE_GRAPH, `City-${tag}`)).toBe(true);
      expect(await inGraph(WORLDVIEW, `Secret-${tag}`)).toBe(false);
      expect(await inGraph(WORLDVIEW, `City-${tag}`)).toBe(false);
      const bob = await engine.getRecentFacts(AGENT, 50, 'bob');
      expect(bob).not.toContain(`Secret-${tag}`);
      expect(bob).not.toContain(`City-${tag}`);
    });
  }

  // What owner, another guest and the speaker see after a guest contradicts the owner.
  for (const source of ['user', 'agent']) {
    it(`source ${source}: a guest cannot replace the owner's value; only the guest sees their own`, async () => {
      await store.update(`INSERT DATA { GRAPH <urn:shared:ontology> {
        <urn:ontofelia:core#livesIn> a <http://www.w3.org/2002/07/owl#FunctionalProperty> . } }`);
      const say = (object: string, c: ToolContext) => tool.execute(
        { subject: 'Anna', subjectType: 'Person', predicate: 'livesIn', object, objectType: 'literal', source }, c);
      expect((await say('Berlin', ctx('owner', true))).success).toBe(true);
      expect((await say('Paris', ctx('alice', false))).success).toBe(true);
      const sees = async (u: string) => {
        const f = await engine.getRecentFacts(AGENT, 50, u);
        return ['Berlin', 'Paris'].filter((c) => f.includes(c));
      };
      expect(await sees('owner')).toEqual(['Berlin']);
      expect(await sees('carol')).toEqual(['Berlin']);
      expect(await sees('alice')).toEqual(['Berlin', 'Paris']);
    });
  }

  it('owner: an agent-sourced world fact still goes to the worldview', async () => {
    const res = await tool.execute(
      { subject: 'Anna', subjectType: 'Person', predicate: 'livesIn',
        object: 'OwnerCity', objectType: 'literal' }, ctx('boss', true));
    expect(res.success).toBe(true);
    expect(await inGraph(WORLDVIEW, 'OwnerCity')).toBe(true);
  });
});

describe('memory_retract as a non-owner', () => {
  const S = 'urn:ontofelia:entity:Anna';
  const P = 'urn:ontofelia:core#livesIn';
  let retract: MemoryRetractTool;

  beforeEach(async () => {
    retract = new MemoryRetractTool(store);
    const say = (object: string, c: ToolContext) => tool.execute(
      { subject: 'Anna', subjectType: 'Person', predicate: 'livesIn', object, objectType: 'literal' }, c);
    await say('Berlin', ctx('owner', true));
    await say('Rome', ctx('carol', false));
    await say('Paris', ctx('alice', false));
  });

  const claims = async () => ((await store.query(`SELECT ?o WHERE { GRAPH <urn:${AGENT}:claims> {
    ?c <urn:shared:ontology#claimSubject> <${S}> ; <urn:shared:ontology#claimPredicate> <${P}> ;
       <urn:shared:ontology#claimObject> ?o } } ORDER BY ?o`)).bindings ?? []).map((b) => b.o.value);

  for (const [what, graph] of [
    ['the worldview', WORLDVIEW], ['another guest\'s graph', `urn:${AGENT}:user:carol`], ['the owner\'s graph', `urn:${AGENT}:user:owner`],
  ]) {
    it(`is refused for ${what}, nothing changes`, async () => {
      const res = await retract.execute({ subject: S, predicate: P, graph }, ctx('alice', false));
      expect(res.success).toBe(false);
      expect(res.error).toMatch(/Refused/);
      expect(await claims()).toEqual(['Berlin', 'Paris', 'Rome']);
      expect(await inGraph(WORLDVIEW, 'Berlin')).toBe(true);
    });
  }

  it('without a graph it removes only the guest\'s own fact', async () => {
    const res = await retract.execute({ subject: S, predicate: P }, ctx('alice', false));
    expect(res.success).toBe(true);
    expect(await inGraph(ALICE_GRAPH, 'Paris')).toBe(false);
    expect(await inGraph(WORLDVIEW, 'Berlin')).toBe(true);
    expect(await claims()).toEqual(['Berlin', 'Rome']);
  });

  it('a guest whose id is the owner\'s key may retract nothing', async () => {
    await tool.execute({ subject: 'user', subjectType: 'Person', predicate: 'likes', object: 'OwnerTea', objectType: 'literal' }, ctx('owner', true));
    const graph = `urn:${AGENT}:user:owner`;
    expect(await inGraph(graph, 'OwnerTea')).toBe(true);
    for (const g of [undefined, graph, WORLDVIEW]) {
      const res = await retract.execute(
        { subject: 'urn:ontofelia:entity:user:owner', predicate: 'urn:ontofelia:core#likes', ...(g ? { graph: g } : {}) }, ctx('owner', false));
      expect(res.success).toBe(false);
    }
    expect(await inGraph(graph, 'OwnerTea')).toBe(true);
  });

  it('control: the owner still retracts from the worldview by default', async () => {
    const res = await retract.execute({ subject: S, predicate: P }, ctx('owner', true));
    expect(res.success).toBe(true);
    expect(await inGraph(WORLDVIEW, 'Berlin')).toBe(false);
    expect(await claims()).toEqual(['Paris', 'Rome']);
  });
});
