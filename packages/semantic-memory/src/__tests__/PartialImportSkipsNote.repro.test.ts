/**
 * Repro: a partially imported note is later reported `unchanged` and skipped.
 *
 * `importVault` decides to skip a note with `engine.hasEvidence(agent,
 * sourceUri, contentHash)`: ONE evidence record with the note's source URI and
 * file hash is enough. The facts of a note are stored one by one, so:
 *  - if storing the second fact fails, the first fact already left an evidence
 *    record behind; re-importing the unchanged file then reports `unchanged`
 *    and the second fact never arrives;
 *  - if a file goes 4 -> 5 -> 4 on a functional property, the third import finds
 *    the evidence of the first one (same URI, same hash), reports `unchanged`,
 *    and the stored value stays 5 although the file says 4.
 *
 * The tests assert the CORRECT behaviour and are marked `it.fails` while the
 * defect is there. The two controls (plain `it`) show the harness is sound.
 * Real OxigraphAdapter and real KnowledgeEngine; only the engine's `storeFact`
 * is wrapped in a Proxy that rejects ONE call (the one for the second fact).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createOxigraphTestAdapter, type OxigraphTestAdapter } from './helpers/oxigraphTestAdapter.js';
import { KnowledgeEngine } from '../KnowledgeEngine.js';
import { importVault, type VaultImportReport } from '../ingestion/VaultImporter.js';

const AGENT = 'ontofelia';
const OWL = 'http://www.w3.org/2002/07/owl#';
const NOTE = 'Things/Widget.md';

let store: OxigraphTestAdapter;
let engine: KnowledgeEngine;
let root: string;

const writeNote = (frontmatter: string): void => {
  writeFileSync(join(root, NOTE), `---\n${frontmatter}\n---\n# Widget\n`);
};
const run = (e: KnowledgeEngine): Promise<VaultImportReport> =>
  importVault(e, { root, vaultName: 'demo', agentId: AGENT, apply: true });
const statusOf = (r: VaultImportReport): string | undefined => r.notes.find(n => n.path === NOTE)?.status;

/** Objects of the worldview triples whose predicate IRI contains `fragment`. */
async function objectsOf(fragment: string): Promise<string[]> {
  const r = await store.query(`SELECT ?o WHERE { GRAPH <urn:${AGENT}:worldview> {
    ?s ?p ?o . FILTER(CONTAINS(STR(?p), "${fragment}")) } }`);
  return (r.bindings ?? []).map(b => b.o.value).sort();
}

/** The same engine, but the first `storeFact` of `predicate` rejects. */
function failingOnce(real: KnowledgeEngine, predicate: string): KnowledgeEngine {
  let failed = false;
  return new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === 'storeFact') {
        return async (fact: { predicate: string }, ...rest: unknown[]) => {
          if (!failed && fact.predicate === predicate) {
            failed = true;
            throw new Error('simulated store failure');
          }
          return (target.storeFact as (...a: unknown[]) => Promise<unknown>).call(target, fact, ...rest);
        };
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

beforeEach(async () => {
  store = createOxigraphTestAdapter();
  await store.initialize({ backend: 'oxigraph', type: 'embedded',
    dataDir: mkdtempSync(join(tmpdir(), 'pimp-')), port: 0, endpoint: '' } as never);
  engine = new KnowledgeEngine(store as never);
  await store.update(`INSERT DATA { GRAPH <urn:shared:ontology> {
    <urn:ontofelia:core#weightGrams> a <${OWL}DatatypeProperty>, <${OWL}FunctionalProperty> . } }`);
  root = mkdtempSync(join(tmpdir(), 'pimp-vault-'));
  mkdirSync(join(root, 'Things'));
});

describe('re-import after a partial import', () => {
  it('control: a clean first import, then a re-import, is unchanged and holds both facts', async () => {
    writeNote('type: "[[Gadget]]"\nlabel: Widget\ncolorName: red\nshapeName: round');
    expect(statusOf(await run(engine))).toBe('imported');
    expect(statusOf(await run(engine))).toBe('unchanged');
    expect(await objectsOf('colorName')).toEqual(['red']);
    expect(await objectsOf('shapeName')).toEqual(['round']);
  });

  it.fails('stores the missing second fact when the unchanged file is imported again', async () => {
    writeNote('type: "[[Gadget]]"\nlabel: Widget\ncolorName: red\nshapeName: round');
    await expect(run(failingOnce(engine, 'shapeName'))).rejects.toThrow('simulated store failure');
    // Not vacuous: the first fact made it, the second did not.
    expect(await objectsOf('colorName')).toEqual(['red']);
    expect(await objectsOf('shapeName')).toEqual([]);

    const again = await run(engine);
    expect(statusOf(again)).not.toBe('unchanged');
    expect(await objectsOf('shapeName')).toEqual(['round']);
  });

  it.fails('leaves the last file value after the sequence 4 -> 5 -> 4 on a functional property', async () => {
    writeNote('type: "[[Gadget]]"\nlabel: Widget\nweightGrams: 4');
    expect(statusOf(await run(engine))).toBe('imported');
    writeNote('type: "[[Gadget]]"\nlabel: Widget\nweightGrams: 5');
    expect(statusOf(await run(engine))).toBe('imported');
    expect(await objectsOf('weightGrams')).toEqual(['5']); // not vacuous: the 5 is stored

    writeNote('type: "[[Gadget]]"\nlabel: Widget\nweightGrams: 4');
    const last = await run(engine);
    expect(statusOf(last)).not.toBe('unchanged');
    expect(await objectsOf('weightGrams')).toEqual(['4']);
  });
});
