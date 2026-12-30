/**
 * Privacy of predicate names: a non-owner's new predicate (IRI and label) is
 * registered in that user's own schema graph, never in the shared schema graph
 * that every user can read. Real round-trips on the embedded OxigraphAdapter.
 *
 * Graph IRIs are written out as strings on purpose: the test states the
 * contract, it does not reuse the code under test to build it.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createOxigraphTestAdapter, type OxigraphTestAdapter } from './helpers/oxigraphTestAdapter.js';
import { KnowledgeEngine } from '../KnowledgeEngine.js';
import { OntologyContextProvider } from '../ingestion/OntologyContextProvider.js';
import { getQueryableGraphScope, checkSparqlScope } from '../sparql/scopeGuard.js';
import type { FactInput } from '../types.js';

const AGENT = 'ontofelia';
const SHARED_SCHEMA = `urn:${AGENT}:schema`;
const schemaOf = (u: string) => `urn:${AGENT}:schema:user:${u}`;
const OWL = 'http://www.w3.org/2002/07/owl#';
const ENTITY = `urn:${AGENT}:entity:`;

const ctxOf = (userId: string, isOwner = false) => ({ agentId: AGENT, userId, sessionId: `s-${userId}`, isOwner });
const alice = ctxOf('alice');
const bob = ctxOf('bob');
const owner = ctxOf('boss', true);

let store: OxigraphTestAdapter;
let engine: KnowledgeEngine;

beforeEach(async () => {
  store = createOxigraphTestAdapter();
  await store.initialize({
    backend: 'oxigraph', type: 'embedded',
    dataDir: mkdtempSync(join(tmpdir(), 'guest-predicate-privacy-')), port: 0, endpoint: '',
  } as never);
  engine = new KnowledgeEngine(store as never);
});

const fact = (predicate: string, object: string, extra: Partial<FactInput> = {}): FactInput => ({
  subject: 'Anna', subjectType: 'Person', predicate, object, objectType: 'literal', sourceKind: 'user', ...extra,
});

/** Every named graph whose triples mention `needle` (case-sensitive) in subject, predicate or object. */
async function graphsMentioning(needle: string): Promise<string[]> {
  const res = await store.query(`SELECT DISTINCT ?g WHERE { GRAPH ?g { ?s ?p ?o }
    FILTER(CONTAINS(STR(?s), "${needle}") || CONTAINS(STR(?p), "${needle}") || CONTAINS(STR(?o), "${needle}")) }`);
  return (res.bindings ?? []).map((b) => b.g.value).sort();
}

/** True when `graph` is in the set of graphs `who` may query, by the real scope guard. */
function readable(graph: string, who: { userId?: string; isOwner?: boolean }): boolean {
  const scope = getQueryableGraphScope(AGENT, { ...who, sessionId: `s-${who.userId}` });
  return checkSparqlScope(`SELECT * WHERE { GRAPH <${graph}> { ?s ?p ?o } }`, scope).ok;
}

async function schemaLabels(graph: string): Promise<string[]> {
  const res = await store.query(`SELECT ?l WHERE { GRAPH <${graph}> { ?p <http://www.w3.org/2000/01/rdf-schema#label> ?l } }`);
  return (res.bindings ?? []).map((b) => b.l.value);
}

describe('guest predicate stays out of the shared schema graph', () => {
  it('the name occurs only in graphs the other guest cannot query', async () => {
    const res = await engine.storeFact(fact('hasSecretIllness', 'Flu'), alice);
    expect(res.success).toBe(true);
    expect(res.newProperties).toEqual([res.predicateUri]);

    const graphs = await graphsMentioning('hasSecretIllness');
    for (const g of graphs) {
      expect(readable(g, { userId: 'bob' }), `bob can read ${g}`).toBe(false);
      expect(readable(g, { userId: 'boss', isOwner: true }) && g.startsWith(`urn:${AGENT}:schema`),
        `owner scope includes ${g}`).toBe(false);
    }
    expect(graphs).not.toContain(SHARED_SCHEMA);
    // Positive control (the scan is not blind): the scan finds the name where it is supposed to be.
    expect(graphs).toContain(schemaOf('alice'));
    expect(await schemaLabels(schemaOf('alice'))).toContain('hasSecretIllness');
    expect(await schemaLabels(SHARED_SCHEMA)).toEqual([]);

    // A real query as the other guest over the shared schema graph finds nothing.
    const bobScope = getQueryableGraphScope(AGENT, { userId: 'bob', sessionId: 's-bob', isOwner: false });
    const q = `SELECT ?s ?p ?o WHERE { GRAPH <${SHARED_SCHEMA}> { ?s ?p ?o } }`;
    expect(checkSparqlScope(q, bobScope).ok).toBe(true);
    expect(((await store.query(q)).bindings ?? [])).toEqual([]);
    // ... and the guest's own schema graph is outside his scope, inside her own.
    expect(readable(schemaOf('alice'), { userId: 'bob' })).toBe(false);
    expect(readable(schemaOf('alice'), { userId: 'alice' })).toBe(true);
  });

  it('the ontology context lists it for its author only', async () => {
    await engine.storeFact(fact('hasSecretIllness', 'Flu'), alice);
    const provider = new OntologyContextProvider(store as never, AGENT);
    const labels = async (u?: string) => (await provider.getCompact(u)).properties.map((p) => p.label);
    expect(await labels('alice')).toContain('hasSecretIllness');
    expect(await labels('bob')).not.toContain('hasSecretIllness');
    expect(await labels()).not.toContain('hasSecretIllness');
    // No cache across users: the author's call before and after does not leak.
    expect(await labels('bob')).not.toContain('hasSecretIllness');
  });

  it('listKnownEntities does not offer the predicate label', async () => {
    await engine.storeFact(fact('hasSecretIllness', 'Flu'), alice);
    for (const u of ['alice', 'bob', undefined]) {
      expect(await engine.listKnownEntities(AGENT, u)).not.toContain('hasSecretIllness');
    }
    expect(await engine.listKnownEntities(AGENT, 'alice')).toContain('Anna');
  });
});

describe('guest with a private predicate: recall, duplicates, supersession', () => {
  const predicateIri = () => engine.toPropertyUri('hasSecretIllness');

  it('recall returns the fact with the predicate label', async () => {
    await engine.storeFact(fact('hasSecretIllness', 'Flu'), alice);
    const facts = await engine.getEntityFacts([`${ENTITY}Anna`], { agentId: AGENT, userId: 'alice' });
    const f = facts.find((x) => x.predicate === predicateIri());
    expect(f?.predicateLabel).toBe('hasSecretIllness');
    expect(f?.objectLabel).toBe('Flu');
    const about = await engine.getFactsAbout(['Anna'], AGENT, 20, 'alice');
    expect(about).toContain('hasSecretIllness');
    expect(about).toContain('Flu');
    // The other guest sees neither.
    expect(await engine.getFactsAbout(['Anna'], AGENT, 20, 'bob')).not.toContain('Flu');
    expect(await engine.getEntityFacts([`${ENTITY}Anna`], { agentId: AGENT, userId: 'bob' })).toEqual([]);
  });

  it('a repeat is a duplicate, also with other case in the predicate', async () => {
    const first = await engine.storeFact(fact('hasSecretIllness', 'Flu'), alice);
    expect(first.tripleCount).toBeGreaterThan(0);
    for (const spelling of ['hasSecretIllness', 'HASSECRETILLNESS', 'hassecretillness']) {
      const again = await engine.storeFact(fact(spelling, 'Flu'), alice);
      expect(again.tripleCount, spelling).toBe(0);
      expect(again.claimUri, spelling).toBeUndefined();
      expect(again.newProperties, spelling).toEqual([]);
      expect(again.predicateUri, spelling).toBe(first.predicateUri);
      const [p] = await engine.previewFacts([fact(spelling, 'Flu')], alice);
      expect(p.duplicate, spelling).toBe(true);
    }
    // Exactly one declaration, in the guest's own schema graph.
    expect(await schemaLabels(schemaOf('alice'))).toEqual(['hasSecretIllness']);
  });

  it('supersession works for a functional predicate', async () => {
    await store.update(`INSERT DATA { GRAPH <urn:shared:ontology> { <${predicateIri()}> a <${OWL}FunctionalProperty> . } }`);
    await engine.storeFact(fact('hasSecretIllness', 'Flu'), alice);
    const [preview] = await engine.previewFacts([fact('hasSecretIllness', 'Cold')], alice);
    expect(preview.wouldSupersede.length).toBeGreaterThan(0);
    await engine.storeFact(fact('hasSecretIllness', 'Cold'), alice);
    const facts = (await engine.getEntityFacts([`${ENTITY}Anna`], { agentId: AGENT, userId: 'alice' }))
      .filter((f) => f.predicate === predicateIri());
    expect(facts).toHaveLength(1);
    expect(facts[0].objectLabel).toBe('Cold');
    expect(facts[0].superseded?.previousLabel?.toLowerCase()).toBe('flu');
  });
});

describe('two guests, the same new predicate', () => {
  it('each registers and recalls their own; neither scope shows the other', async () => {
    const a = await engine.storeFact(fact('hasNickname', 'Annie'), alice);
    const b = await engine.storeFact(fact('hasNickname', 'Nan'), bob);
    expect(a.newProperties).toContain(a.predicateUri);
    expect(b.newProperties).toContain(b.predicateUri);
    expect(await schemaLabels(schemaOf('alice'))).toEqual(['hasNickname']);
    expect(await schemaLabels(schemaOf('bob'))).toEqual(['hasNickname']);
    expect(await schemaLabels(SHARED_SCHEMA)).toEqual([]);
    expect(readable(schemaOf('bob'), { userId: 'alice' })).toBe(false);
    expect(readable(schemaOf('alice'), { userId: 'bob' })).toBe(false);
    expect(await engine.getFactsAbout(['Anna'], AGENT, 20, 'alice')).toContain('Annie');
    expect(await engine.getFactsAbout(['Anna'], AGENT, 20, 'alice')).not.toContain('Nan');
    expect(await engine.getFactsAbout(['Anna'], AGENT, 20, 'bob')).toContain('Nan');
    expect(await engine.getFactsAbout(['Anna'], AGENT, 20, 'bob')).not.toContain('Annie');
  });
});

describe('owner predicates stay shared', () => {
  it('the owner registers in the shared schema graph and a guest reuses it', async () => {
    const o = await engine.storeFact(fact('worksAtCompany', 'ACME'), owner);
    expect(o.newProperties).toEqual([o.predicateUri]);
    expect(await schemaLabels(SHARED_SCHEMA)).toEqual(['worksAtCompany']);
    expect(await schemaLabels(schemaOf('boss'))).toEqual([]);

    const g = await engine.storeFact(fact('worksAtCompany', 'Initech'), alice);
    expect(g.success).toBe(true);
    expect(g.predicateUri).toBe(o.predicateUri);
    expect(g.newProperties).toEqual([]);
    expect(await schemaLabels(schemaOf('alice'))).toEqual([]);
  });
});

describe('a later label-equal owner predicate does not capture the guest', () => {
  it('the guest keeps their own IRI; the re-assertion is a duplicate', async () => {
    const g1 = await engine.storeFact(fact('hasCat', 'Tom'), alice);
    expect(await schemaLabels(schemaOf('alice'))).toEqual(['hasCat']);
    const o = await engine.storeFact(fact('hascat', 'Felix'), owner);
    expect(o.predicateUri).not.toBe(g1.predicateUri);
    expect(await schemaLabels(SHARED_SCHEMA)).toEqual(['hascat']);

    const g2 = await engine.storeFact(fact('hasCat', 'Tom'), alice);
    expect(g2.tripleCount).toBe(0);
    expect(g2.predicateUri).toBe(g1.predicateUri);
    const [p] = await engine.previewFacts([fact('hasCat', 'Tom')], alice);
    expect(p.duplicate).toBe(true);
    // Another guest, who has no own entry, resolves to the owner's.
    const b = await engine.storeFact(fact('hasCat', 'Rex'), bob);
    expect(b.predicateUri).toBe(o.predicateUri);
  });
});

describe('minted classes and entities of a guest', () => {
  it('class names, entity IRIs and entity labels stay in graphs the other guest cannot read', async () => {
    const res = await engine.storeFact(
      { subject: 'Zeta Clinic', subjectType: 'SecretClinic', predicate: 'treatedAt', object: 'Orchid Ward',
        objectType: 'SecretWard', sourceKind: 'user' },
      alice,
    );
    expect(res.success).toBe(true);
    for (const needle of ['SecretClinic', 'SecretWard', 'Zeta_Clinic', 'Zeta Clinic', 'Orchid_Ward', 'Orchid Ward']) {
      const graphs = await graphsMentioning(needle);
      expect(graphs.length, `positive control for ${needle}`).toBeGreaterThan(0);
      for (const g of graphs) expect(readable(g, { userId: 'bob' }), `${needle} readable by bob in ${g}`).toBe(false);
    }
  });
});
