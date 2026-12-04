/**
 * Regression guard: a note is `unchanged` only if its last COMPLETED import had
 * the same content hash.
 *
 * Facts of a note are stored one by one, so a single evidence record with the
 * note's source URI and hash does not prove that the import finished. Guarded
 * cases:
 *  - a failure while storing the second fact leaves the first fact behind; the
 *    next import of the unchanged file must store the missing fact;
 *  - a file that goes 4 -> 5 -> 4 on a functional property must end with 4;
 *  - an old-style store (evidence but no completion record) is re-imported once
 *    without duplicating anything, then reported `unchanged`;
 *  - a dry run after a partial import reports `would-import` and writes nothing,
 *    and an unchanged re-import writes nothing.
 * Real OxigraphAdapter and real KnowledgeEngine; only the engine's `storeFact`
 * is wrapped in a Proxy that rejects ONE call (the one for the second fact).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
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
let dataDir: string;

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
  dataDir = mkdtempSync(join(tmpdir(), 'pimp-'));
  store = createOxigraphTestAdapter();
  await store.initialize({ backend: 'oxigraph', type: 'embedded',
    dataDir, port: 0, endpoint: '' } as never);
  engine = new KnowledgeEngine(store as never);
  await store.update(`INSERT DATA { GRAPH <urn:shared:ontology> {
    <urn:ontofelia:core#weightGrams> a <${OWL}DatatypeProperty>, <${OWL}FunctionalProperty> . } }`);
  root = mkdtempSync(join(tmpdir(), 'pimp-vault-'));
  mkdirSync(join(root, 'Things'));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

/** Number of triples in the whole store, the import-completion records excluded. */
async function tripleCount(): Promise<number> {
  const r = await store.query(`SELECT (COUNT(*) AS ?n) WHERE { GRAPH ?g { ?s ?p ?o
    FILTER(!CONTAINS(STR(?p), "importCompletedHash")) } }`);
  return Number(r.bindings?.[0]?.n.value);
}

describe('re-import after a partial import', () => {
  it('control: a clean first import, then a re-import, is unchanged and holds both facts', async () => {
    writeNote('type: "[[Gadget]]"\nlabel: Widget\ncolorName: red\nshapeName: round');
    expect(statusOf(await run(engine))).toBe('imported');
    expect(statusOf(await run(engine))).toBe('unchanged');
    expect(await objectsOf('colorName')).toEqual(['red']);
    expect(await objectsOf('shapeName')).toEqual(['round']);
  });

  it('stores the missing second fact when the unchanged file is imported again', async () => {
    writeNote('type: "[[Gadget]]"\nlabel: Widget\ncolorName: red\nshapeName: round');
    await expect(run(failingOnce(engine, 'shapeName'))).rejects.toThrow('simulated store failure');
    // Not vacuous: the first fact made it, the second did not.
    expect(await objectsOf('colorName')).toEqual(['red']);
    expect(await objectsOf('shapeName')).toEqual([]);

    const again = await run(engine);
    expect(statusOf(again)).not.toBe('unchanged');
    expect(await objectsOf('shapeName')).toEqual(['round']);
  });

  it('leaves the last file value after the sequence 4 -> 5 -> 4 on a functional property', async () => {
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

  const TWO_FACTS = 'type: "[[Gadget]]"\nlabel: Widget\ncolorName: red\nshapeName: round';

  it('re-imports once an old-style store without completion record, without duplicates, then reports unchanged', async () => {
    writeNote(TWO_FACTS);
    expect(statusOf(await run(engine))).toBe('imported');
    await store.update(`DELETE WHERE { GRAPH ?g { ?s <urn:shared:ontology#importCompletedHash> ?o } }`);
    const before = await tripleCount();

    expect(statusOf(await run(engine))).toBe('imported');
    expect(await tripleCount()).toBe(before);
    expect(await objectsOf('colorName')).toEqual(['red']);
    expect(await objectsOf('shapeName')).toEqual(['round']);
    expect(statusOf(await run(engine))).toBe('unchanged');
    expect(await tripleCount()).toBe(before);
  });

  it('a dry run after a partial import reports would-import and writes nothing', async () => {
    writeNote(TWO_FACTS);
    await expect(run(failingOnce(engine, 'shapeName'))).rejects.toThrow('simulated store failure');
    const before = await store.query('SELECT (COUNT(*) AS ?n) WHERE { GRAPH ?g { ?s ?p ?o } }');

    const dry = await importVault(engine, { root, vaultName: 'demo', agentId: AGENT, apply: false });
    expect(statusOf(dry)).toBe('would-import');
    const after = await store.query('SELECT (COUNT(*) AS ?n) WHERE { GRAPH ?g { ?s ?p ?o } }');
    expect(after.bindings?.[0].n.value).toBe(before.bindings?.[0].n.value);
    expect(await objectsOf('shapeName')).toEqual([]);
  });

  it('a completed import followed by an unchanged re-import writes nothing', async () => {
    writeNote(TWO_FACTS);
    expect(statusOf(await run(engine))).toBe('imported');
    const before = await store.query('SELECT (COUNT(*) AS ?n) WHERE { GRAPH ?g { ?s ?p ?o } }');
    expect(statusOf(await run(engine))).toBe('unchanged');
    const dry = await importVault(engine, { root, vaultName: 'demo', agentId: AGENT, apply: false });
    expect(statusOf(dry)).toBe('unchanged');
    const after = await store.query('SELECT (COUNT(*) AS ?n) WHERE { GRAPH ?g { ?s ?p ?o } }');
    expect(after.bindings?.[0].n.value).toBe(before.bindings?.[0].n.value);
  });
});
