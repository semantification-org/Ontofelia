/**
 * Regression guard: an interrupted preference shift is completed by the next run.
 *
 * When a new preference B qualifies, the consolidation writes B, then its
 * promotion episode, and then withdraws the earlier preference A. If a run is
 * interrupted part-way, the next run finds B already registered (or already
 * present in the graph); it must still write the missing promotion episode and
 * withdraw A, and it must write nothing at all when the shift is complete.
 * Pinned:
 *  - the withdrawal write of A fails (B and its episode are already written);
 *  - the write of B's promotion episode fails (B is already in the graph);
 *  - a further healthy run after a completed shift writes nothing new.
 *
 * Real OxigraphAdapter, real KnowledgeEngine, real EpisodicMemory. The store is
 * wrapped in a Proxy that rejects ONE kind of update, matched on the query
 * text, while armed; every other call passes through.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { rm } from 'node:fs/promises';
import type { TriplestoreAdapter } from '@ontofelia/core';
import { createOxigraphTestAdapter } from './helpers/oxigraphTestAdapter.js';
import { KnowledgeEngine } from '../KnowledgeEngine.js';
import { GraphRegistry } from '../utils/GraphRegistry.js';
import { ChoiceCapture } from '../cognitive/ChoiceCapture.js';
import {
  PreferenceConsolidation,
  CORE_PREFERENCE_PREDICATE,
  preferenceObject,
} from '../cognitive/PreferenceConsolidation.js';

const AGENT = 'ontofelia';
const DAY = 86_400_000;
const T0 = Date.parse('2026-09-01T10:00:00.000Z');
const AB = ['/model a', '/model b'];
const userGraph = (k: string) => `urn:${AGENT}:user:${k}`;
const objA = preferenceObject('/model a', AB);
const objB = preferenceObject('/model b', AB);
const at = (day: number) => new Date(T0 + day * DAY);

describe('an interrupted preference shift', { timeout: 60_000 }, () => {
  let dir: string;
  let store: TriplestoreAdapter;
  let capture: ChoiceCapture;
  let armed: ((query: string) => boolean) | undefined;
  let rejected: number;
  let flaky: TriplestoreAdapter;
  let n = 0;

  beforeEach(async () => {
    dir = `/tmp/pref-shift-repro-${Math.random().toString(16).slice(2)}`;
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

  /** A is promoted with healthy stores, B qualifies; the first run with B then fails at `failOn`. */
  async function interruptedThenRecovered(failOn: (query: string) => boolean): Promise<void> {
    const healthy = new PreferenceConsolidation(store, AGENT, new KnowledgeEngine(store, undefined, GraphRegistry.create([AGENT])));
    await shiftTo('/model a', 0);
    expect((await healthy.run(undefined, at(3))).promoted).toBe(1);
    expect(await prefObjects()).toEqual([objA]);
    await shiftTo('/model b', 4);

    armed = failOn;
    const broken = new PreferenceConsolidation(flaky, AGENT, new KnowledgeEngine(flaky, undefined, GraphRegistry.create([AGENT])));
    // The run may reject or report the failure; either way the injected failure must have hit.
    await broken.run(undefined, at(8)).catch(() => undefined);
    expect(rejected).toBeGreaterThan(0);
    armed = undefined;

    await healthy.run(undefined, at(9));
  }

  const isWithdrawalOfA = (q: string) => q.includes('"superseded"') && q.includes('supersededBy');
  const isPromotionEpisodeWrite = (q: string) => q.includes('consolidation-promoted');

  it('control: without any failure a shift leaves only B', async () => {
    const job = new PreferenceConsolidation(store, AGENT, new KnowledgeEngine(store, undefined, GraphRegistry.create([AGENT])));
    await shiftTo('/model a', 0);
    await job.run(undefined, at(3));
    await shiftTo('/model b', 4);
    await job.run(undefined, at(8));
    expect(await prefObjects()).toEqual([objB]);
  });

  it('after a failed withdrawal of A, the next run completes the shift', async () => {
    await interruptedThenRecovered(isWithdrawalOfA);
    expect(await prefObjects()).toEqual([objB]);
  });

  it('after a failure between writing B and its promotion episode, the next run completes the shift', async () => {
    await interruptedThenRecovered((q) => isPromotionEpisodeWrite(q) && q.includes('claim-hash:'));
    expect(await prefObjects()).toEqual([objB]);
  });

  it('a further healthy run after a completed shift writes nothing new', async () => {
    await interruptedThenRecovered(isWithdrawalOfA);
    expect(await prefObjects()).toEqual([objB]);
    const size = async () =>
      Number((await store.query('SELECT (COUNT(*) AS ?n) WHERE { GRAPH ?g { ?s ?p ?o } }')).bindings?.[0]?.n?.value);
    const before = await size();
    const healthy = new PreferenceConsolidation(store, AGENT, new KnowledgeEngine(store, undefined, GraphRegistry.create([AGENT])));
    const report = await healthy.run(undefined, at(10));
    expect(report.promoted).toBe(0);
    expect(report.superseded).toBe(0);
    expect(await size()).toBe(before);
    expect(await prefObjects()).toEqual([objB]);
  });
});
