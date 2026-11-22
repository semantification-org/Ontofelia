/**
 * Repro: the retention sweep erases the consolidation ledger.
 *
 * The preference consolidation withdraws an earlier preference of the same
 * signature only if its claim hash is in the ledger, and the ledger is read
 * from the `consolidation-promoted` episodes. With retention enabled those
 * episodes are collapsed into a daily summary after the cold age (90 days by
 * default) and the summary keeps no hash, while the promoted fact stays in the
 * user graph. When new choices later qualify another value for the same
 * alternatives, the old preference is no longer withdrawn and two
 * contradicting preferences stand.
 *
 * The test asserts the correct behaviour (only the new preference stands) and
 * is marked `it.fails` while the defect is there, so the suite stays green.
 * Real OxigraphAdapter, real KnowledgeEngine, real EpisodicMemory; explicit
 * times, no sleeping.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { rm } from 'node:fs/promises';
import type { TriplestoreAdapter } from '@ontofelia/core';
import { createOxigraphTestAdapter } from './helpers/oxigraphTestAdapter.js';
import { KnowledgeEngine } from '../KnowledgeEngine.js';
import { GraphRegistry } from '../utils/GraphRegistry.js';
import { EpisodicMemory } from '../cognitive/EpisodicMemory.js';
import { ChoiceCapture } from '../cognitive/ChoiceCapture.js';
import {
  PreferenceConsolidation,
  CORE_PREFERENCE_PREDICATE,
  choiceSignature,
  preferenceClaimHash,
  preferenceObject,
} from '../cognitive/PreferenceConsolidation.js';

const AGENT = 'ontofelia';
const DAY = 86_400_000;
const T0 = Date.parse('2026-01-01T10:00:00.000Z');
const AB = ['/model a', '/model b'];
const userGraph = (k: string) => `urn:${AGENT}:user:${k}`;
const objA = preferenceObject('/model a', AB);
const objB = preferenceObject('/model b', AB);
const hashOf = (chosen: string) => preferenceClaimHash('anna', choiceSignature(AB), chosen);

describe('retention and the promotion ledger', { timeout: 60_000 }, () => {
  let dir: string;
  let store: TriplestoreAdapter;
  let em: EpisodicMemory;
  let capture: ChoiceCapture;
  let job: PreferenceConsolidation;
  let n = 0;

  beforeEach(async () => {
    dir = `/tmp/ret-ledger-repro-${Math.random().toString(16).slice(2)}`;
    store = createOxigraphTestAdapter();
    await store.initialize({ backend: 'oxigraph', type: 'embedded', dataDir: dir, port: 0, endpoint: '' });
    const engine = new KnowledgeEngine(store, undefined, GraphRegistry.create([AGENT]));
    em = new EpisodicMemory(store, AGENT);
    capture = new ChoiceCapture(store, AGENT);
    job = new PreferenceConsolidation(store, AGENT, engine);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  async function choose(session: string, day: number, chosen: string): Promise<void> {
    const ref = `telegram:anna:${++n}`;
    const o = await capture.recordOffer({
      forUser: 'anna', factGraph: userGraph('anna'), sessionId: session, channel: 'telegram', offerRef: ref,
      buttons: AB.map((v) => ({ text: v.toUpperCase(), callbackData: v })), now: new Date(T0 + day * DAY),
    });
    expect(o.recorded).toBe(true);
    const c = await capture.recordChoice({
      forUser: 'anna', offerRef: ref, callbackData: chosen, now: new Date(T0 + day * DAY + 60_000),
    });
    expect(c.recorded).toBe(true);
  }

  /** Three choices of `chosen` in three sessions on three days from `firstDay`. */
  async function shiftTo(chosen: string, firstDay: number): Promise<void> {
    for (let i = 0; i < 3; i++) await choose(`s-${chosen}-${firstDay + i}`, firstDay + i, chosen);
  }

  const prefObjects = async (): Promise<string[]> =>
    ((await store.query(`SELECT ?o WHERE { GRAPH <${userGraph('anna')}> { ?s <${CORE_PREFERENCE_PREDICATE}> ?o } }`)).bindings ?? [])
      .map((b) => b.o.value).sort();

  /** A is promoted, `tick` optionally runs the retention sweep, then B qualifies and is consolidated. */
  async function shiftAfter(retentionDays: number | null): Promise<void> {
    await shiftTo('/model a', 0);
    expect((await job.run(undefined, new Date(T0 + 3 * DAY))).promoted).toBe(1);
    expect(await prefObjects()).toEqual([objA]);
    expect((await em.activePromotedHashes('anna')).has(hashOf('/model a'))).toBe(true);

    if (retentionDays !== null) {
      const report = await em.retentionTick(new Date(T0 + retentionDays * DAY), { enabled: true });
      expect(report.deleted).toBeGreaterThan(0);
      // Positive control: the ledger entry of A is gone, the fact of A is still there.
      expect((await em.activePromotedHashes('anna')).has(hashOf('/model a'))).toBe(false);
      expect(await prefObjects()).toEqual([objA]);
    }

    const base = (retentionDays ?? 3) + 1;
    await shiftTo('/model b', base);
    const r = await job.run(undefined, new Date(T0 + (base + 4) * DAY));
    expect(r.promoted).toBe(1);
  }

  it('control: without the retention sweep, a consistent shift withdraws A', async () => {
    await shiftAfter(null);
    expect(await prefObjects()).toEqual([objB]);
  });

  it.fails('after retention has collapsed the promotion episode, a consistent shift still withdraws A', async () => {
    await shiftAfter(100);
    expect(await prefObjects()).toEqual([objB]);
  });
});
