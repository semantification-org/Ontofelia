/**
 * Repro: the vault export -> import round trip loses predicate identity.
 *
 * `buildVaultExport` groups an entity's values by the LOCAL NAME of the
 * predicate IRI, so `https://example.org/a#score` and `https://example.org/b#score`
 * both end up under one frontmatter key `score`. The importer's note mapper only
 * ever sees that key, so a fresh store gets two facts with one and the same
 * predicate and the original two predicates cannot be told apart again.
 *
 * The existing round-trip test (`VaultExportRoundTrip.test.ts`) cannot see this:
 * its oracle normalises namespaces away (it compares predicate LOCAL NAMES), so
 * it stays green when the predicate IRIs change. This file compares FULL IRIs.
 *
 * The test asserts the CORRECT behaviour and is marked `it.fails` while the
 * defect is there. The control (plain `it`) shows the export itself carries
 * both values, i.e. the loss happens on the way back, and the harness is sound.
 * Real OxigraphAdapter and real KnowledgeEngine on both sides.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createOxigraphTestAdapter, type OxigraphTestAdapter } from './helpers/oxigraphTestAdapter.js';
import { KnowledgeEngine } from '../KnowledgeEngine.js';
import { importVault } from '../ingestion/VaultImporter.js';
import { buildVaultExport, writeVaultExport } from '../export/VaultExporter.js';

const AGENT = 'ontofelia';
const WV = `urn:${AGENT}:worldview`;
const PRED_A = 'https://example.org/a#score';
const PRED_B = 'https://example.org/b#score';

async function newEngine(): Promise<{ store: OxigraphTestAdapter; engine: KnowledgeEngine; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'rtpi-'));
  const store = createOxigraphTestAdapter();
  await store.initialize({ backend: 'oxigraph', type: 'embedded', dataDir: dir, port: 0, endpoint: '' } as never);
  return { store, engine: new KnowledgeEngine(store as never), dir };
}

/** Full predicate IRI and literal of every worldview triple whose predicate ends in `score`. */
async function scoreTriples(store: OxigraphTestAdapter): Promise<string[]> {
  const r = await store.query(`SELECT ?p ?o WHERE { GRAPH <${WV}> { ?s ?p ?o .
    FILTER(STRENDS(STR(?p), "score")) } }`);
  return (r.bindings ?? []).map(b => `${b.p.value} ${b.o.value}`).sort();
}

async function seededSource(): Promise<{ engine: KnowledgeEngine; store: OxigraphTestAdapter; dirs: string[] }> {
  const src = await newEngine();
  const ctx = { agentId: AGENT, sessionId: 'seed', isOwner: false, ingestionRunId: 'vault-import-seed' };
  for (const [p, o] of [['type', 'skos:Concept'], [PRED_A, 'left'], [PRED_B, 'right']]) {
    const r = await src.engine.storeFact({
      subject: 'Alpha', subjectType: 'Concept', predicate: p, object: o,
      objectType: p === 'type' ? 'Concept' : 'literal', sourceKind: 'tool', status: 'accepted',
      evidenceType: 'document', sourceUri: 'vault://seed/seed.md', contentHash: 'sha256:seed',
    } as never, ctx);
    expect(r.success).toBe(true);
  }
  return { ...src, dirs: [src.dir] };
}

describe('vault export -> import keeps predicate identity', () => {
  it('control: the source store holds the two predicates, and the export carries both values', async () => {
    const src = await seededSource();
    try {
      expect(await scoreTriples(src.store)).toEqual([`${PRED_A} left`, `${PRED_B} right`]);
      const built = await buildVaultExport(src.engine, { agentId: AGENT });
      const note = built.notes.find(n => n.subject.endsWith('Alpha'));
      expect(note).toBeDefined();
      expect(note!.content).toContain('left');
      expect(note!.content).toContain('right');
    } finally {
      for (const d of src.dirs) rmSync(d, { recursive: true, force: true });
    }
  });

  it.fails('a fresh store holds exactly the two original predicate IRIs after the round trip', async () => {
    const src = await seededSource();
    const out = mkdtempSync(join(tmpdir(), 'rtpi-out-'));
    const fresh = await newEngine();
    try {
      await writeVaultExport(src.engine, { agentId: AGENT, dir: join(out, 'vault') });
      const rep = await importVault(fresh.engine, { root: join(out, 'vault'), vaultName: 'rt', agentId: AGENT, apply: true });
      expect(rep.notes.every(n => n.status === 'imported')).toBe(true);
      // Full IRIs, not local names: both predicates must come back as they were.
      expect(await scoreTriples(fresh.store)).toEqual([`${PRED_A} left`, `${PRED_B} right`]);
    } finally {
      for (const d of [...src.dirs, out, fresh.dir]) rmSync(d, { recursive: true, force: true });
    }
  });
});
