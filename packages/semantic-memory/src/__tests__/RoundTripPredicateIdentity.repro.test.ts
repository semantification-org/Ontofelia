/**
 * Regression guard: the vault export -> import round trip keeps predicate identity.
 *
 * An entity's values used to be grouped by the LOCAL NAME of the predicate
 * IRI, so `https://example.org/a#score` and `https://example.org/b#score`
 * collapsed into one frontmatter key `score` and a fresh store got two facts
 * with one and the same predicate. The export now writes the short local name
 * only when the importer maps it back to the same IRI (the engine's own core
 * namespace) and the full IRI otherwise; the importer keeps an absolute-IRI
 * key verbatim as the predicate.
 *
 * `VaultExportRoundTrip.test.ts` compares full predicate IRIs as well. This
 * file isolates the collision case, and also pins the short key of a core
 * predicate and the import of a note written with short keys only.
 * Real OxigraphAdapter and real KnowledgeEngine on both sides.
 */
import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import * as yaml from 'js-yaml';
import { createOxigraphTestAdapter, type OxigraphTestAdapter } from './helpers/oxigraphTestAdapter.js';
import { KnowledgeEngine } from '../KnowledgeEngine.js';
import { importVault } from '../ingestion/VaultImporter.js';
import { buildVaultExport, writeVaultExport } from '../export/VaultExporter.js';

const AGENT = 'ontofelia';
const WV = `urn:${AGENT}:worldview`;
const PRED_A = 'https://example.org/a#score';
const PRED_B = 'https://example.org/b#score';
const CORE_LIVES_IN = 'urn:ontofelia:core#livesIn';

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

  it('a fresh store holds exactly the two original predicate IRIs after the round trip', async () => {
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

  it('a core-namespace predicate keeps its short key and round-trips', async () => {
    const src = await newEngine();
    const out = mkdtempSync(join(tmpdir(), 'rtpi-out-'));
    const fresh = await newEngine();
    try {
      const ctx = { agentId: AGENT, sessionId: 'seed', isOwner: false, ingestionRunId: 'vault-import-seed' };
      for (const [p, o, t] of [['type', 'skos:Concept', 'Concept'], ['livesIn', 'Berlin', 'literal'], [PRED_A, 'left', 'literal']]) {
        const r = await src.engine.storeFact({
          subject: 'Alpha', subjectType: 'Concept', predicate: p, object: o, objectType: t,
          sourceKind: 'tool', status: 'accepted', evidenceType: 'document',
          sourceUri: 'vault://seed/seed.md', contentHash: 'sha256:seed',
        } as never, ctx);
        expect(r.success).toBe(true);
      }
      const built = await buildVaultExport(src.engine, { agentId: AGENT });
      const note = built.notes.find(n => n.subject.endsWith('Alpha'))!;
      const fm = yaml.load(/^---\n([\s\S]*?)\n---\n/.exec(note.content)![1], { schema: yaml.CORE_SCHEMA }) as Record<string, unknown>;
      expect(fm.livesIn).toBe('Berlin');
      expect(fm[PRED_A]).toBe('left');
      expect(Object.keys(fm)).not.toContain(CORE_LIVES_IN);
      await writeVaultExport(src.engine, { agentId: AGENT, dir: join(out, 'vault') });
      await importVault(fresh.engine, { root: join(out, 'vault'), vaultName: 'rt', agentId: AGENT, apply: true });
      const r = await fresh.store.query(`SELECT ?o WHERE { GRAPH <${WV}> { ?s <${CORE_LIVES_IN}> ?o } }`);
      expect((r.bindings ?? []).map(b => b.o.value)).toEqual(['Berlin']);
    } finally {
      for (const d of [src.dir, out, fresh.dir]) rmSync(d, { recursive: true, force: true });
    }
  });

  it('a note written with a short key only still imports as a core predicate', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rtpi-old-'));
    const fresh = await newEngine();
    try {
      mkdirSync(join(root, 'Concept'));
      writeFileSync(join(root, 'Concept', 'Alpha.md'), '---\ntype: "[[skos:Concept]]"\nlabel: Alpha\nscore: left\n---\n# Alpha\n');
      const rep = await importVault(fresh.engine, { root, vaultName: 'old', agentId: AGENT, apply: true });
      expect(rep.notes.every(n => n.status === 'imported')).toBe(true);
      expect(await scoreTriples(fresh.store)).toEqual(['urn:ontofelia:core#score left']);
    } finally {
      for (const d of [root, fresh.dir]) rmSync(d, { recursive: true, force: true });
    }
  });
});
