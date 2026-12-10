/**
 * Regression guard: a preference that was withdrawn but whose `consolidation-superseded`
 * episode was lost is released by a later run.
 *
 * When the consolidation shifts from preference A to preference B, it promotes B,
 * withdraws A (the claim becomes "superseded") and only then appends a
 * `consolidation-superseded` episode. That episode's `superseded-hash:` tag is what
 * releases A's entry in the promotion ledger. If the episode write fails, A is
 * withdrawn but used to stay in the ledger for good: later runs found nothing left to
 * withdraw, and when the user settled on A again, A counted as "already promoted" and B
 * was never withdrawn, so the graph kept B although the newest choices said A.
 *
 * Pinned: a later run writes the missing episode and releases A (whether B still
 * qualifies or the choices have already turned back to A), A is then promoted again
 * and B withdrawn, and a preference the user retracted by hand is never released.
 *
 * Real OxigraphAdapter, real KnowledgeEngine, real EpisodicMemory. The store is
 * wrapped in a Proxy that rejects ONE kind of update, matched on the query text,
 * while armed; every other call passes through.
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
const CORE = 'urn:shared:ontology#';
const CLAIMS = `urn:${AGENT}:claims`;
const DAY = 86_400_000;
const T0 = Date.parse('2026-09-01T10:00:00.000Z');
const AB = ['/model a', '/model b'];
const userGraph = (k: string) => `urn:${AGENT}:user:${k}`;
const objA = preferenceObject('/model a', AB);
const objB = preferenceObject('/model b', AB);
const hashA = preferenceClaimHash('anna', choiceSignature(AB), '/model a');
const at = (day: number) => new Date(T0 + day * DAY);

describe('a withdrawn preference whose superseded episode was lost', { timeout: 60_000 }, () => {
  let dir: string;
  let store: TriplestoreAdapter;
  let capture: ChoiceCapture;
  let em: EpisodicMemory;
  let armed: ((query: string) => boolean) | undefined;
  let rejected: number;
  let flaky: TriplestoreAdapter;
  let n = 0;

  beforeEach(async () => {
    dir = `/tmp/superseded-lost-repro-${Math.random().toString(16).slice(2)}`;
    store = createOxigraphTestAdapter();
    await store.initialize({ backend: 'oxigraph', type: 'embedded', dataDir: dir, port: 0, endpoint: '' });
    armed = undefined;
    rejected = 0;
    flaky = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === 'update') {
          return async (query: string) => {
            if (armed?.(query)) {
              rejected++;
              throw new Error('injected write failure');
            }
            return target.update(query);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    capture = new ChoiceCapture(store, AGENT);
    em = new EpisodicMemory(store, AGENT);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  async function shiftTo(chosen: string, firstDay: number): Promise<void> {
    for (let i = 0; i < 3; i++) {
      const day = firstDay + i;
      const ref = `telegram:anna:${++n}`;
      expect((await capture.recordOffer({
        forUser: 'anna', factGraph: userGraph('anna'), sessionId: `s-${chosen}-${day}`, channel: 'telegram',
        offerRef: ref, buttons: AB.map((v) => ({ text: v.toUpperCase(), callbackData: v })), now: at(day),
      })).recorded).toBe(true);
      expect((await capture.recordChoice({
        forUser: 'anna', offerRef: ref, callbackData: chosen, now: new Date(at(day).getTime() + 60_000),
      })).recorded).toBe(true);
    }
  }

  const prefObjects = async (): Promise<string[]> =>
    ((await store.query(`SELECT ?o WHERE { GRAPH <${userGraph('anna')}> { ?s <${CORE_PREFERENCE_PREDICATE}> ?o } }`)).bindings ?? [])
      .map((b) => b.o.value).sort();

  const claimStatus = async (obj: string): Promise<string[]> =>
    ((await store.query(`SELECT ?st WHERE { GRAPH <${CLAIMS}> { ?c <${CORE}claimObject> ${JSON.stringify(obj)} ;
      <${CORE}sourceKind> "consolidation-preference" ; <${CORE}assertedInGraph> <${userGraph('anna')}> ; <${CORE}status> ?st } }`)).bindings ?? [])
      .map((b) => b.st.value).sort();

  const supersededEpisodesFor = async (hash: string): Promise<number> =>
    (await em.recent('anna', 500)).filter(
      (e) => e.episodeType === 'consolidation-superseded' && e.tags.includes(`superseded-hash:${hash}`),
    ).length;

  const healthyJob = () =>
    new PreferenceConsolidation(store, AGENT, new KnowledgeEngine(store, undefined, GraphRegistry.create([AGENT])));

  /**
   * A is promoted, B qualifies; the run that shifts to B withdraws A and then fails to
   * append the superseded episode (when `inject`). A healthy run follows at day 9 unless
   * `healthyRunAfter` is false.
   */
  async function shiftWithLostEpisode(inject: boolean, healthyRunAfter = true): Promise<void> {
    const healthy = healthyJob();
    await shiftTo('/model a', 0);
    expect((await healthy.run(undefined, at(3))).promoted).toBe(1);
    await shiftTo('/model b', 4);

    if (inject) {
      armed = (q) => q.includes('consolidation-superseded');
      const broken = new PreferenceConsolidation(flaky, AGENT, new KnowledgeEngine(flaky, undefined, GraphRegistry.create([AGENT])));
      await broken.run(undefined, at(8)).catch(() => undefined);
      // Exactly one update was rejected: the append of the superseded episode.
      expect(rejected).toBe(1);
      armed = undefined;
      // The shift itself went through: B is in, A is withdrawn.
      expect(await prefObjects()).toEqual([objB]);
      expect(await claimStatus(objA)).toEqual(['superseded']);
      expect(await supersededEpisodesFor(hashA)).toBe(0);
    } else {
      await healthy.run(undefined, at(8));
      expect(await supersededEpisodesFor(hashA)).toBe(1);
    }
    if (healthyRunAfter) await healthy.run(undefined, at(9));
  }

  it('(a) a further healthy run releases A: its ledger entry goes and exactly one superseded episode exists', async () => {
    await shiftWithLostEpisode(true);
    const ledger = await new EpisodicMemory(store, AGENT).activePromotedHashes('anna');
    expect(ledger.has(hashA)).toBe(false);
    expect(await supersededEpisodesFor(hashA)).toBe(1);
  });

  it('(b) when the choices turn back to A, A is accepted again and B is withdrawn', async () => {
    await shiftWithLostEpisode(true);
    await shiftTo('/model a', 10);
    await healthyJob().run(undefined, at(14));
    expect(await prefObjects()).toEqual([objA]);
    expect(await claimStatus(objB)).toEqual(['superseded']);
    expect(await claimStatus(objA)).toContain('accepted');
  });

  it('(c) control: without any failure the same sequence ends with A accepted and B withdrawn', async () => {
    await shiftWithLostEpisode(false);
    await shiftTo('/model a', 10);
    await healthyJob().run(undefined, at(14));
    expect(await prefObjects()).toEqual([objA]);
    expect(await claimStatus(objB)).toEqual(['superseded']);
    expect(await claimStatus(objA)).toContain('accepted');
  });

  it('(e) the choices turn back to A before any healthy run: A is released, promoted again, B withdrawn', async () => {
    await shiftWithLostEpisode(true, false);
    await shiftTo('/model a', 10);
    const r = await healthyJob().run(undefined, at(14));
    expect(r.promoted).toBe(1);
    expect(await prefObjects()).toEqual([objA]);
    expect(await claimStatus(objB)).toEqual(['superseded']);
    expect(await claimStatus(objA)).toEqual(['accepted', 'superseded']);
    // Healthy repeated runs write nothing new.
    const size = async () =>
      Number((await store.query('SELECT (COUNT(*) AS ?n) WHERE { GRAPH ?g { ?s ?p ?o } }')).bindings?.[0]?.n?.value);
    const before = await size();
    const again = await healthyJob().run(undefined, at(15));
    expect(again.promoted + again.superseded).toBe(0);
    expect(await size()).toBe(before);
  });

  it('(d) a preference the user retracted by hand is neither released nor promoted again', async () => {
    const job = healthyJob();
    await shiftTo('/model a', 0);
    await job.run(undefined, at(3));
    const claimsA = ((await store.query(`SELECT ?c WHERE { GRAPH <${CLAIMS}> { ?c <${CORE}sourceKind> "consolidation-preference" ;
      <${CORE}status> "accepted" } }`)).bindings ?? []).map((b) => b.c.value);
    expect(claimsA).toHaveLength(1);
    // The user retracts A by hand: the triple and the claim are gone, no episode is written.
    await store.update(`DELETE WHERE { GRAPH <${userGraph('anna')}> { ?s <${CORE_PREFERENCE_PREDICATE}> ?o } }`);
    await store.update(`DELETE WHERE { GRAPH <${CLAIMS}> { <${claimsA[0]}> ?p ?o } }`);
    await shiftTo('/model b', 4);
    await job.run(undefined, at(8));
    await shiftTo('/model a', 9);
    const r = await job.run(undefined, at(13));
    await job.run(undefined, at(14));
    expect(r.alreadyPromoted).toBe(1);
    expect((await new EpisodicMemory(store, AGENT).activePromotedHashes('anna')).has(hashA)).toBe(true);
    expect(await supersededEpisodesFor(hashA)).toBe(0);
    expect(await prefObjects()).toEqual([objB]);
  });
});
