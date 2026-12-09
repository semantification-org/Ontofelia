/**
 * Regression guard: every `core:` term the engine writes for claims and
 * conflicts must be declared in the shipped core ontology.
 *
 * The completeness check in ClaimSupersededBy.test.ts skips a list of
 * optional metadata terms. This file runs the same check on a real storeFact
 * round trip with no skip list and names every undeclared term in the failure
 * message. The control checks that terms are written at all and that the
 * check tells a declared term from an undeclared one.
 * Real round-trips on the embedded OxigraphAdapter.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { createOxigraphTestAdapter, type OxigraphTestAdapter } from './helpers/oxigraphTestAdapter.js';
import { KnowledgeEngine } from '../KnowledgeEngine.js';

const AGENT = 'ontofelia';
const LIVES = 'urn:ontofelia:core#livesIn';
const CORE = 'urn:shared:ontology#';
const OWL = 'http://www.w3.org/2002/07/owl#';
const CLAIMS = `urn:${AGENT}:claims`;
const CONFLICTS = `urn:${AGENT}:conflicts`;
const ctx = { agentId: AGENT, userId: 'alice', sessionId: 's', isOwner: false };
const TTL = join(dirname(fileURLToPath(import.meta.url)), '..', 'ontologies', 'ontofelia-core.ttl');

let store: OxigraphTestAdapter;
let dataDir: string;
let engine: KnowledgeEngine;

const livesIn = (place: string) => engine.storeFact(
  { subject: 'Anna', subjectType: 'Person', predicate: 'livesIn', object: place,
    objectType: 'Place', sourceKind: 'user' },
  ctx,
);

/** Every distinct `core:` term used as a predicate in the claims and conflicts graphs. */
async function writtenTerms(): Promise<string[]> {
  const r = await store.query(`SELECT DISTINCT ?t WHERE {
    { GRAPH <${CLAIMS}> { ?s ?t ?o } } UNION { GRAPH <${CONFLICTS}> { ?s ?t ?o } }
    FILTER(STRSTARTS(STR(?t), "${CORE}")) }`);
  return (r.bindings ?? []).map(b => b.t.value).sort();
}

const isDeclared = (t: string) => store.ask(`ASK { GRAPH <urn:test:tbox> { <${t}> a ?k } }`);

beforeEach(async () => {
  store = createOxigraphTestAdapter();
  dataDir = mkdtempSync(join(tmpdir(), 'claim-terms-'));
  await store.initialize({ backend: 'oxigraph', type: 'embedded',
    dataDir, port: 0, endpoint: '' } as never);
  engine = new KnowledgeEngine(store as never);
  await store.update(`INSERT DATA { GRAPH <urn:shared:ontology> {
    <${LIVES}> a <${OWL}ObjectProperty>, <${OWL}FunctionalProperty> . } }`);
  await store.putGraph('urn:test:tbox', readFileSync(TTL, 'utf-8'), 'turtle');
  await livesIn('Hamburg');
  await livesIn('Berlin');
});

afterEach(async () => {
  await store.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('every core: term written for claims and conflicts is declared (no filter)', () => {
  it('control: terms are written, and the check recognises a declared one', async () => {
    const used = await writtenTerms();
    expect(used.length).toBeGreaterThan(8);
    expect(await isDeclared(`${CORE}supersededBy`)).toBe(true);
    expect(await isDeclared(`${CORE}noSuchTermEverWritten`)).toBe(false);
  });

  it('no written term is undeclared', async () => {
    const undeclared: string[] = [];
    for (const t of await writtenTerms()) if (!(await isDeclared(t))) undeclared.push(t);
    expect(undeclared, `undeclared: ${undeclared.join(', ')}`).toEqual([]);
  });
});
