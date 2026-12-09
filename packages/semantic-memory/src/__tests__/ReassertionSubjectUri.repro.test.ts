/**
 * Repro: the duplicate path of `storeFact` returns the wrong subject IRI for a user fact.
 *
 * When a user states a fact about themselves ("User" as subject), the first
 * store canonicalises the subject to the user's own entity IRI
 * (`urn:ontofelia:entity:user:<id>`) and the claim records that IRI. When the
 * same fact is stated again, the duplicate path returns
 * `toEntityUri(fact.subject)` instead, which is `urn:ontofelia:entity:User`.
 * The result then names a different subject than the claim it points at, so a
 * caller cannot rely on `subjectUri` of a duplicate.
 *
 * The `it.fails` test states the correct behaviour and is expected to fail
 * until the duplicate path uses the same canonical subject as the first store.
 * The control (a subject that is not the user) returns the same IRI both times
 * and is a plain `it`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { rm } from 'node:fs/promises';
import type { TriplestoreAdapter } from '@ontofelia/core';
import { createOxigraphTestAdapter } from './helpers/oxigraphTestAdapter.js';
import { KnowledgeEngine } from '../KnowledgeEngine.js';
import { GraphRegistry } from '../utils/GraphRegistry.js';
import type { FactContext, FactInput } from '../types.js';

const AGENT = 'ontofelia';
const CORE = 'urn:shared:ontology#';
const CLAIMS = `urn:${AGENT}:claims`;

const ctx = (userId: string, session: string): FactContext => ({
  agentId: AGENT, userId, sessionId: session, isOwner: false, recordReassertion: true,
});
const userFact = (): FactInput => ({
  subject: 'User', predicate: 'likes', object: 'Tea', objectType: 'literal', sourceSpan: 'I like tea',
  confidenceLabel: 'high', status: 'accepted',
});
const worldFact = (): FactInput => ({
  subject: 'Anna', subjectType: 'Person', predicate: 'worksAt', object: 'Acme', objectType: 'Organization',
  sourceKind: 'user', sourceSpan: 'Anna works at Acme', confidenceLabel: 'high', status: 'accepted',
});

describe('subject IRI returned for a re-asserted fact', () => {
  let dir: string;
  let store: TriplestoreAdapter;
  let engine: KnowledgeEngine;

  beforeEach(async () => {
    dir = `/tmp/reassert-subject-${Math.random().toString(16).slice(2)}`;
    store = createOxigraphTestAdapter();
    await store.initialize({ backend: 'oxigraph', type: 'embedded', dataDir: dir, port: 0, endpoint: '' });
    engine = new KnowledgeEngine(store, undefined, GraphRegistry.create([AGENT]));
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }).catch(() => {}); });

  async function claimSubject(claim: string): Promise<string> {
    const r = await store.query(`SELECT ?s WHERE { GRAPH <${CLAIMS}> { <${claim}> <${CORE}claimSubject> ?s } }`);
    return r.bindings![0]!.s.value;
  }

  it('control: the first store of a user fact returns the claim subject (canonical user IRI)', async () => {
    const first = await engine.storeFact(userFact(), ctx('anna', 's1'));
    expect(first.subjectUri).toBe('urn:ontofelia:entity:user:anna');
    expect(await claimSubject(first.claimUri!)).toBe(first.subjectUri);
  });

  it('control: a re-asserted fact about a non-user subject returns the same IRI both times', async () => {
    const first = await engine.storeFact(worldFact(), ctx('anna', 's1'));
    const again = await engine.storeFact(worldFact(), ctx('anna', 's2'));
    expect(again.tripleCount).toBe(0);
    expect(again.subjectUri).toBe(first.subjectUri);
    expect(again.subjectUri).toBe(await claimSubject(first.claimUri!));
  });

  it.fails('a re-asserted user fact returns the same subject IRI as the first store and the claim', async () => {
    const first = await engine.storeFact(userFact(), ctx('anna', 's1'));
    const again = await engine.storeFact(userFact(), ctx('anna', 's2'));
    expect(again.tripleCount).toBe(0);
    expect(again.reassertedClaimUri).toBe(first.claimUri);
    expect(again.subjectUri).toBe(first.subjectUri);
    expect(again.subjectUri).toBe(await claimSubject(first.claimUri!));
  });
});
