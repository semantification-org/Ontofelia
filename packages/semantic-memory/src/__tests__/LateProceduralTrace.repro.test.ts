/**
 * Regression guard: a procedural trace that is stored after a consolidation run
 * is still counted, exactly once.
 *
 * Traces carry the tool's start time as `executedAt`, but a cycle stores them
 * only after it has finished. An incremental run advances its watermark to the
 * upper edge of its window (by default "now" minus a fixed 2 minute lag), so a
 * trace whose tool started before the watermark but which is written after the
 * run (a cycle longer than the lag) used to be skipped by every later run. Each
 * trace now carries a "not yet consolidated" marker that the run which counts
 * it removes, so such a trace is picked up by the next run and never twice.
 * Traces written before the marker existed are still windowed by time only.
 *
 * Real OxigraphAdapter and real ProceduralMemory, explicit times, no sleeping.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { TriplestoreAdapter } from '@ontofelia/core';
import { createOxigraphTestAdapter } from './helpers/oxigraphTestAdapter.js';
import { GraphRegistry } from '../utils/GraphRegistry.js';
import { GraphUriResolver } from '../utils/GraphUriResolver.js';
import { ProceduralMemory, CONSOLIDATION_LAG_MS, type TraceInput } from '../cognitive/ProceduralMemory.js';

const AGENT = 'ontofelia';
const COGT = 'urn:shared:ontology#cog/';
const GOAL = `${COGT}AnswerQuestion`;
const T0 = Date.UTC(2026, 9, 14, 12, 0, 0);
const at = (min: number) => new Date(T0 + min * 60_000);

function trace(executedAtMin: number): TraceInput {
  return {
    toolName: 'searchKb',
    toolArgsHash: 'h',
    toolArgsBrief: 'query',
    executedAt: at(executedAtMin),
    durationMs: 10,
    outcome: 'success',
    forGoalType: GOAL,
    sequencePos: 1,
  };
}

async function successCount(store: TriplestoreAdapter): Promise<number> {
  const g = GraphUriResolver.getCogProceduralGraph(AGENT);
  const r = await store.query(`
    SELECT ?succ WHERE { GRAPH <${g}> {
      ?s a <${COGT}Skill> ; <${COGT}toolName> "searchKb" ; <${COGT}successCount> ?succ } }`);
  return Number(r.bindings![0].succ.value);
}

async function pendingCount(store: TriplestoreAdapter): Promise<number> {
  const g = GraphUriResolver.getCogProceduralGraph(AGENT);
  const r = await store.query(`
    SELECT ?t WHERE { GRAPH <${g}> { ?t <${COGT}awaitingConsolidation> ?m } }`);
  return r.bindings?.length ?? 0;
}

async function stripMarker(store: TriplestoreAdapter, traceUri: string): Promise<void> {
  const g = GraphUriResolver.getCogProceduralGraph(AGENT);
  await store.update(`
    DELETE { GRAPH <${g}> { <${traceUri}> <${COGT}awaitingConsolidation> ?m } }
    WHERE  { GRAPH <${g}> { <${traceUri}> <${COGT}awaitingConsolidation> ?m } }`);
}

describe('procedural traces stored after a consolidation run', () => {
  let store: TriplestoreAdapter;
  let pm: ProceduralMemory;
  let dataDir: string;

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    store = createOxigraphTestAdapter();
    dataDir = mkdtempSync(join(tmpdir(), 'late-trace-'));
    await store.initialize({
      backend: 'oxigraph', type: 'embedded',
      dataDir, port: 0, endpoint: '',
    });
    pm = new ProceduralMemory(store, AGENT, GraphRegistry.create([AGENT]));
    // A run at minute 7 with the default lag leaves the watermark at minute 5.
    expect(CONSOLIDATION_LAG_MS).toBe(120_000);
    await pm.recordTrace(trace(1));
    await pm.consolidateIncremental({ until: new Date(at(7).getTime() - CONSOLIDATION_LAG_MS), firstWindowMs: 86_400_000 * 10 });
    expect((await pm.getWatermark())?.toISOString()).toBe(at(5).toISOString());
    expect(await successCount(store)).toBe(1);
  });

  it('control: a trace whose tool started after the watermark is counted by the next run', async () => {
    await pm.recordTrace(trace(10));
    await pm.consolidateIncremental({ until: at(20) });
    expect(await successCount(store)).toBe(2);
  });

  it('a trace stored late, with a tool start before the watermark, is counted by the next run', async () => {
    // The tool started at minute 3 (before the watermark at minute 5); its cycle
    // ended and stored the trace only after the run above.
    await pm.recordTrace(trace(3));
    await pm.consolidateIncremental({ until: at(20) });
    expect(await successCount(store)).toBe(2);
  });

  it('a late trace is counted once; further runs over the same data add nothing', async () => {
    await pm.recordTrace(trace(3));
    await pm.consolidateIncremental({ until: at(20) });
    expect(await successCount(store)).toBe(2);
    await pm.consolidateIncremental({ until: at(20) });
    await pm.consolidateIncremental({ until: at(30) });
    expect(await successCount(store)).toBe(2);
    expect(await pendingCount(store)).toBe(0);
  });

  it('a marked trace that starts after the window edge waits for a later run', async () => {
    await pm.recordTrace(trace(25));
    await pm.consolidateIncremental({ until: at(20) });
    expect(await successCount(store)).toBe(1);
    await pm.consolidateIncremental({ until: at(30) });
    expect(await successCount(store)).toBe(2);
  });

  it('upgrade: traces consolidated before markers existed are not counted again', async () => {
    // A trace written by the earlier code carries no marker; the first run counts it by time.
    const legacy = await pm.recordTrace(trace(6));
    await stripMarker(store, legacy);
    await pm.consolidateIncremental({ until: at(20) });
    expect(await successCount(store)).toBe(2);
    // Later runs must not count it again, and a new marked
    // trace is counted once.
    await pm.recordTrace(trace(22));
    await pm.consolidateIncremental({ until: at(30) });
    await pm.consolidateIncremental({ until: at(40) });
    expect(await successCount(store)).toBe(3);
  });

  it('upgrade: an unmarked trace behind the watermark stays uncounted (time window only)', async () => {
    const legacy = await pm.recordTrace(trace(3));
    await stripMarker(store, legacy);
    await pm.consolidateIncremental({ until: at(20) });
    expect(await successCount(store)).toBe(1);
  });

  it('retention removes old traces together with their marker and keeps recent ones', async () => {
    const DAY = 86_400_000;
    await pm.recordTrace(trace(4)); // old, still marked (never consolidated)
    await pm.recordTrace({ ...trace(0), executedAt: new Date(T0 + 39 * DAY) }); // recent, marked
    expect(await pendingCount(store)).toBe(2);
    // Cutoff is 10 days after T0: the setup trace (counted, marker cleared) and
    // the marked old trace go; the recent one stays with its marker.
    const report = await pm.purgeOldTraces(new Date(T0 + 40 * DAY), 30);
    expect(report.tracesDropped).toBe(2);
    expect(await pendingCount(store)).toBe(1);
    // The aggregate is untouched by retention.
    expect(await successCount(store)).toBe(1);
  });
});
