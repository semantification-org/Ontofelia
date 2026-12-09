/**
 * Regression guard: the retention sweep keeps the consolidation ledger.
 *
 * The preference consolidation withdraws an earlier preference of the same
 * signature only if its claim hash is in the ledger, and the ledger is read
 * from the `consolidation-promoted` episodes. The retention sweep used to
 * collapse those episodes into a daily summary (cold age) or reduce them to a
 * tombstone (frozen age), losing the hash while the promoted fact stayed in the
 * user graph; a later shift then left two contradicting preferences standing.
 * The sweep now leaves the ledger episodes alone in every tier.
 *
 * The tests assert that a shift still withdraws the old preference after a
 * sweep at cold age and at frozen age, and that other episodes are still
 * collapsed or reduced (so the sweep demonstrably ran). A further test runs
 * the sweep after a shift, when a `consolidation-superseded` episode exists:
 * the withdrawal must survive the sweep, or the withdrawn preference would
 * count as active again and a shift back would leave two standing.
 * Real OxigraphAdapter, real KnowledgeEngine, real EpisodicMemory; explicit
 * times, no sleeping.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
    dir = await mkdtemp(join(tmpdir(), 'ret-ledger-'));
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
      // Positive control: the sweep reduced other episodes.
      expect(report.deleted + report.frozen).toBeGreaterThan(0);
      // The ledger entry of A and the fact of A are both still there.
      expect((await em.activePromotedHashes('anna')).has(hashOf('/model a'))).toBe(true);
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

  it('after a cold-age retention sweep, a consistent shift still withdraws A', async () => {
    await shiftAfter(100);
    expect(await prefObjects()).toEqual([objB]);
  });

  it('after a frozen-age retention sweep, the ledger is intact, other episodes are reduced, and the shift withdraws A', async () => {
    await shiftAfter(400);
    expect(await prefObjects()).toEqual([objB]);
    // Positive control: non-ledger episodes of the same age are frozen tombstones.
    const frozen = (await store.query(
      `SELECT (COUNT(?ep) AS ?n) WHERE { GRAPH <urn:${AGENT}:cog:episodic> { ?ep <urn:shared:ontology#cog/frozen> ?f } }`,
    )).bindings?.[0]?.n?.value;
    expect(Number(frozen)).toBeGreaterThan(0);
    // The ledger episodes themselves were not frozen.
    expect((await em.activePromotedHashes('anna')).has(hashOf('/model a'))).toBe(false);
    expect((await em.activePromotedHashes('anna')).has(hashOf('/model b'))).toBe(true);
  });

  /** A promoted, then B (A superseded). Optionally a frozen-age sweep AFTER the shift. Then back to A. */
  async function thereAndBack(sweep: boolean): Promise<void> {
    await shiftTo('/model a', 0);
    expect((await job.run(undefined, new Date(T0 + 3 * DAY))).promoted).toBe(1);
    await shiftTo('/model b', 10);
    await job.run(undefined, new Date(T0 + 13 * DAY));
    expect(await prefObjects()).toEqual([objB]);
    expect((await em.activePromotedHashes('anna')).has(hashOf('/model a'))).toBe(false);
    expect((await em.activePromotedHashes('anna')).has(hashOf('/model b'))).toBe(true);

    if (sweep) {
      const report = await em.retentionTick(new Date(T0 + 413 * DAY), { enabled: true });
      // Positive control: the sweep reduced other episodes.
      expect(report.deleted + report.frozen).toBeGreaterThan(0);
      // The ledger must still say: A withdrawn, B active.
      const active = await em.activePromotedHashes('anna');
      expect({ a: active.has(hashOf('/model a')), b: active.has(hashOf('/model b')) }).toEqual({ a: false, b: true });
      expect(await prefObjects()).toEqual([objB]);
    }

    // Back to A, after the sweep time.
    await shiftTo('/model a', 420);
    await job.run(undefined, new Date(T0 + 423 * DAY));
    expect(await prefObjects()).toEqual([objA]);
    const after = await em.activePromotedHashes('anna');
    expect({ a: after.has(hashOf('/model a')), b: after.has(hashOf('/model b')) }).toEqual({ a: true, b: false });
  }

  it('control: without a sweep, A -> B -> A ends with A alone', async () => {
    await thereAndBack(false);
  });

  it('with a frozen-age sweep after the shift to B, the ledger still says A withdrawn, and A -> B -> A ends with A alone', async () => {
    await thereAndBack(true);
  });
});
