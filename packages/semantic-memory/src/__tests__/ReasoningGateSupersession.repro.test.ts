/**
 * Regression guard: the reasoning gate is consulted before a superseding write.
 *
 * When a new value arrives for a functional property (livesIn: Hamburg ->
 * Koeln), `storeFact` retires the old claim. Retirement used to await
 * `reasoner.materialize` to drop the entailments of the retired triple before
 * the gate decided about the NEW fact, so above the owner-set threshold a
 * correction still paid for a synchronous reasoner run. The gate is now decided
 * first: above the threshold a correction makes zero `materialize` calls, and
 * the catch-up removes the old value's entailments and keeps the new one's.
 *
 * Real OxigraphAdapter, real KnowledgeEngine, real native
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
async function materializeCallsDuringSupersession(
  threshold: number | null,
  afterwards?: (engine: KnowledgeEngine, store: ReturnType<typeof createOxigraphTestAdapter>) => Promise<void>,
): Promise<number> {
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
  const calls = materialize.mock.calls.length;
  if (afterwards) await afterwards(engine, store);
  return calls;
}

describe('reasoning gate on a superseding write', () => {
  it('control: with the gate off, a correction runs the reasoner', async () => {
    expect(await materializeCallsDuringSupersession(null)).toBeGreaterThanOrEqual(1);
  });

  it('control: below the threshold, a correction runs the reasoner', async () => {
    expect(await materializeCallsDuringSupersession(1_000_000)).toBeGreaterThanOrEqual(1);
  });

  it('above the threshold, a correction does not call reasoner.materialize', async () => {
    expect(await materializeCallsDuringSupersession(1)).toBe(0);
  });

  it('above the threshold, the catch-up drops the old value\'s entailments and keeps the new one\'s', async () => {
    // livesIn is a sub-property of relatedTo, so each value entails
    // `Anna relatedTo <value>` in the inferred graph.
    const related = async (store: ReturnType<typeof createOxigraphTestAdapter>, name: string) =>
      store.ask(`ASK { GRAPH <urn:ontofelia:inferred> {
        <urn:ontofelia:entity:Anna> <urn:ontofelia:core#relatedTo> <urn:ontofelia:entity:${name}> } }`);
    let beforeCatchUp = true;
    const calls = await materializeCallsDuringSupersession(1, async (engine, store) => {
      // Positive control: the gated correction left the old entailment behind.
      beforeCatchUp = await related(store, 'Hamburg');
      const result = await engine.catchUpInferredGraphs(AGENT);
      expect(result.status).toBe('ran');
      expect(await related(store, 'Hamburg')).toBe(false);
      expect(await related(store, 'Koeln')).toBe(true);
    });
    expect(calls).toBe(0);
    expect(beforeCatchUp).toBe(true);
  });
});
