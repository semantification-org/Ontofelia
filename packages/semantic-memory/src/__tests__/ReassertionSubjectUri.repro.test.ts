/**
 * Regression guard: the duplicate path of `storeFact` names the same terms as
 * the first store.
 *
 * When a user states a fact about themselves ("User" as subject), the first
 * store canonicalises the subject to the user's own entity IRI
 * (`urn:ontofelia:entity:user:<id>`) and the claim records that IRI. A
 * re-assertion of the same fact must return that same IRI (and the same
 * predicate and object IRIs), not a freshly slugged `urn:ontofelia:entity:User`.
 * The tests also cover a second user (no cross-user leak), the predicate and
 * object IRIs, and a user fact whose object names the user.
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

describe('terms returned for a re-asserted fact', () => {
  let dir: string;
  let store: TriplestoreAdapter;
  let engine: KnowledgeEngine;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'reassert-subject-'));
    store = createOxigraphTestAdapter();
    await store.initialize({ backend: 'oxigraph', type: 'embedded', dataDir: dir, port: 0, endpoint: '' });
    engine = new KnowledgeEngine(store, undefined, GraphRegistry.create([AGENT]));
  });
  afterEach(async () => {
    const closable = store as { close?: () => Promise<void> | void; shutdown?: () => Promise<void> | void };
    await (closable.close ?? closable.shutdown)?.call(store);
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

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

  it('a re-asserted user fact returns the same subject IRI as the first store and the claim', async () => {
    const first = await engine.storeFact(userFact(), ctx('anna', 's1'));
    const again = await engine.storeFact(userFact(), ctx('anna', 's2'));
    expect(again.tripleCount).toBe(0);
    expect(again.reassertedClaimUri).toBe(first.claimUri);
    expect(again.subjectUri).toBe(first.subjectUri);
    expect(again.subjectUri).toBe(await claimSubject(first.claimUri!));
  });

  it('a second user gets their own canonical IRI both times (no cross-user leak)', async () => {
    const annaFirst = await engine.storeFact(userFact(), ctx('anna', 's1'));
    const bobFirst = await engine.storeFact(userFact(), ctx('bob', 's3'));
    const bobAgain = await engine.storeFact(userFact(), ctx('bob', 's4'));
    expect(bobFirst.subjectUri).toBe('urn:ontofelia:entity:user:bob');
    expect(bobAgain.tripleCount).toBe(0);
    expect(bobAgain.subjectUri).toBe('urn:ontofelia:entity:user:bob');
    expect(bobAgain.subjectUri).not.toBe(annaFirst.subjectUri);
    expect(bobAgain.reassertedClaimUri).toBe(bobFirst.claimUri);
  });

  it('a duplicate returns the predicate and object IRIs of the first store', async () => {
    const lit = await engine.storeFact(userFact(), ctx('anna', 's1'));
    const litAgain = await engine.storeFact(userFact(), ctx('anna', 's2'));
    expect(litAgain.predicateUri).toBe(lit.predicateUri);
    expect(litAgain.objectUri).toBe(lit.objectUri);

    const first = await engine.storeFact(worldFact(), ctx('anna', 's1'));
    const again = await engine.storeFact(worldFact(), ctx('anna', 's2'));
    expect(again.tripleCount).toBe(0);
    expect(again.predicateUri).toBe(first.predicateUri);
    expect(again.objectUri).toBe(first.objectUri);
  });

  it('a user fact whose object names the user returns the same object IRI both times', async () => {
    const fact = (): FactInput => ({
      subject: 'User', predicate: 'knows', object: 'User', objectType: 'Person', sourceSpan: 'I know myself',
      confidenceLabel: 'high', status: 'accepted',
    });
    const first = await engine.storeFact(fact(), ctx('anna', 's1'));
    const again = await engine.storeFact(fact(), ctx('anna', 's2'));
    expect(again.tripleCount).toBe(0);
    expect(again.subjectUri).toBe(first.subjectUri);
    expect(again.objectUri).toBe(first.objectUri);
  });
});
