/**
 * Regression guard: the duplicate check resolves subject and object exactly
 * like the first write.
 *
 * The first store finds an existing entity by its label (here a node at
 * `urn:test:org:acme-inc` labelled "Acme", whose IRI is not the slug of its
 * label). Storing the same fact again must be detected as a duplicate and be
 * recorded as a re-assertion on the existing claim, whether the label-resolved
 * entity is the object or the subject.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TriplestoreAdapter } from '@ontofelia/core';
import { createOxigraphTestAdapter } from './helpers/oxigraphTestAdapter.js';
import { KnowledgeEngine } from '../KnowledgeEngine.js';
import { GraphRegistry } from '../utils/GraphRegistry.js';
import type { FactContext, FactInput } from '../types.js';

const AGENT = 'ontofelia';
const WORLDVIEW = `urn:${AGENT}:worldview`;
const RDFS_LABEL = 'http://www.w3.org/2000/01/rdf-schema#label';
const ACME = 'urn:test:org:acme-inc';

const ctx = (session: string): FactContext => ({
  agentId: AGENT, userId: 'anna', sessionId: session, isOwner: false, recordReassertion: true,
});
const base = { sourceKind: 'user', confidenceLabel: 'high', status: 'accepted' } as const;
const objectByLabel = (): FactInput => ({
  ...base, subject: 'Anna', subjectType: 'Person', predicate: 'worksAt', object: 'Acme',
  objectType: 'Organization', sourceSpan: 'Anna works at Acme',
});
const subjectByLabel = (): FactInput => ({
  ...base, subject: 'Acme', subjectType: 'Organization', predicate: 'locatedIn', object: 'Hamburg',
  objectType: 'Place', sourceSpan: 'Acme is in Hamburg',
});
const objectBySlug = (): FactInput => ({
  ...base, subject: 'Anna', subjectType: 'Person', predicate: 'worksAt', object: 'Globex',
  objectType: 'Organization', sourceSpan: 'Anna works at Globex',
});
const objectLiteral = (): FactInput => ({
  ...base, subject: 'Anna', subjectType: 'Person', predicate: 'nickname', object: 'Annie',
  objectType: 'literal', sourceSpan: 'Anna is called Annie',
});

describe('duplicate check after a label match', () => {
  let dir: string;
  let store: TriplestoreAdapter;
  let engine: KnowledgeEngine;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'duplicate-label-'));
    store = createOxigraphTestAdapter();
    await store.initialize({ backend: 'oxigraph', type: 'embedded', dataDir: dir, port: 0, endpoint: '' });
    engine = new KnowledgeEngine(store, undefined, GraphRegistry.create([AGENT]));
    await store.update(`INSERT DATA { GRAPH <${WORLDVIEW}> {
      <${ACME}> a <urn:ontofelia:core#Organization> ; <${RDFS_LABEL}> "Acme" . } }`);
  });
  afterEach(async () => {
    const closable = store as { close?: () => Promise<void> | void; shutdown?: () => Promise<void> | void };
    await (closable.close ?? closable.shutdown)?.call(store);
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  async function count(where: string): Promise<number> {
    const r = await store.query(`SELECT (COUNT(*) AS ?n) WHERE { GRAPH ?g { ${where} } }`);
    return Number(r.bindings![0]!.n.value);
  }

  it('control: a slug-resolved object is detected as a duplicate', async () => {
    const first = await engine.storeFact(objectBySlug(), ctx('s1'));
    const again = await engine.storeFact(objectBySlug(), ctx('s2'));
    expect(again.tripleCount).toBe(0);
    expect(again.reassertedClaimUri).toBe(first.claimUri);
  });

  it('control: a literal object is detected as a duplicate', async () => {
    const first = await engine.storeFact(objectLiteral(), ctx('s1'));
    const again = await engine.storeFact(objectLiteral(), ctx('s2'));
    expect(again.tripleCount).toBe(0);
    expect(again.reassertedClaimUri).toBe(first.claimUri);
  });

  it.fails('an object found by its label is detected as a duplicate and re-asserted', async () => {
    const first = await engine.storeFact(objectByLabel(), ctx('s1'));
    expect(first.objectUri).toBe(ACME);
    const again = await engine.storeFact(objectByLabel(), ctx('s2'));
    expect(again.tripleCount).toBe(0);
    expect(again.reassertedClaimUri).toBe(first.claimUri);
    expect(await count(`?s <urn:ontofelia:core#worksAt> <${ACME}>`)).toBe(1);
  });

  it.fails('a non-user subject found by its label is detected as a duplicate and re-asserted', async () => {
    const first = await engine.storeFact(subjectByLabel(), ctx('s1'));
    expect(first.subjectUri).toBe(ACME);
    const again = await engine.storeFact(subjectByLabel(), ctx('s2'));
    expect(again.tripleCount).toBe(0);
    expect(again.reassertedClaimUri).toBe(first.claimUri);
    expect(await count(`<${ACME}> <urn:ontofelia:core#locatedIn> ?o`)).toBe(1);
  });

  it.fails('previewFacts reports a label-resolved fact as a duplicate once stored', async () => {
    await engine.storeFact(objectByLabel(), ctx('s1'));
    const [p] = await engine.previewFacts([objectByLabel()], ctx('s2'));
    expect(p!.duplicate).toBe(true);
  });
});
