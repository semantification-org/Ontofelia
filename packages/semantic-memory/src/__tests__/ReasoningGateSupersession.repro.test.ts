/**
 * Repro: the reasoning gate is consulted too late on a superseding write.
 *
 * When a new value arrives for a functional property (livesIn: Hamburg ->
 * Koeln), `storeFact` first retires the old claim, and that step awaits
 * `reasoner.materialize` to drop the entailments of the retired triple. Only
 * afterwards does the gate decide whether the materialisation for the NEW fact
 * is skipped. So above the owner-set threshold a correction still pays for a
 * synchronous reasoner run, although the gate promises that none happens.
 *
 * The test asserts the correct behaviour (zero `materialize` calls above the
 * threshold) and is marked `it.fails` while the defect is there, so the suite
 * stays green. Real OxigraphAdapter, real KnowledgeEngine, real native
 * reasoner; `materialize` is spied on without being replaced.
 */
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { createOxigraphTestAdapter } from './helpers/oxigraphTestAdapter.js';
import { KnowledgeEngine } from '../KnowledgeEngine.js';
import type { FactInput, FactContext } from '../types.js';

const AGENT = 'ontofelia';
const ONTOLOGY = 'urn:shared:ontology';
const here = dirname(fileURLToPath(import.meta.url));
const CORE_TTL = readFileSync(join(here, '..', 'ontologies', 'ontofelia-core.ttl'), 'utf8');
const ownerCtx: FactContext = { agentId: AGENT, userId: 'owner', sessionId: 's', isOwner: true };

const fact = (object: string): FactInput => ({
  subject: 'Anna', predicate: 'livesIn', object, objectType: 'Place', subjectType: 'Person', sourceKind: 'user',
});

/**
 * Store Anna livesIn Hamburg with the gate off, optionally set a threshold,
 * then store the superseding value and return how often `materialize` ran
 * during that second store only.
 */
async function materializeCallsDuringSupersession(threshold: number | null): Promise<number> {
  const store = createOxigraphTestAdapter();
  await store.initialize({
    backend: 'oxigraph', type: 'embedded',
    dataDir: mkdtempSync(join(tmpdir(), 'rgs-')), port: 0, endpoint: '',
  });
  await store.putGraph(ONTOLOGY, CORE_TTL, 'turtle');
  const engine = new KnowledgeEngine(store as never);
  engine.setLogger({ info: vi.fn(), warn: vi.fn() });
  const reasoner = (engine as unknown as { reasoner: { materialize: (...a: unknown[]) => unknown } }).reasoner;
  const materialize = vi.spyOn(reasoner, 'materialize');

  await engine.storeFact(fact('Hamburg'), ownerCtx);
  if (threshold !== null) await engine.setAsyncThreshold(AGENT, threshold);
  materialize.mockClear();

  await engine.storeFact(fact('Koeln'), ownerCtx);
  // Positive control that the correction really superseded the old value:
  // the old base triple is gone, the new one stands.
  const rows = await store.query(
    `SELECT ?o WHERE { GRAPH ?g { <urn:ontofelia:entity:Anna> <urn:ontofelia:core#livesIn> ?o } }`,
  );
  expect((rows.bindings ?? []).map(b => b.o.value)).toEqual(['urn:ontofelia:entity:Koeln']);
  return materialize.mock.calls.length;
}

describe('reasoning gate on a superseding write', () => {
  it('control: with the gate off, a correction runs the reasoner', async () => {
    expect(await materializeCallsDuringSupersession(null)).toBeGreaterThanOrEqual(1);
  });

  it('control: below the threshold, a correction runs the reasoner', async () => {
    expect(await materializeCallsDuringSupersession(1_000_000)).toBeGreaterThanOrEqual(1);
  });

  it.fails('above the threshold, a correction does not call reasoner.materialize', async () => {
    expect(await materializeCallsDuringSupersession(1)).toBe(0);
  });
});
