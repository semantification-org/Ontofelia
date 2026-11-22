/**
 * Repro: a procedural trace that is stored late falls behind the watermark and
 * is never counted.
 *
 * Traces carry the tool's start time as `executedAt`, but a cycle stores them
 * only after it has finished. `consolidateIncremental` advances its watermark
 * to the upper edge of the window (the default edge is "now" minus a fixed
 * 2 minute lag) and the next run only reads traces strictly after the
 * watermark. A trace whose tool started before the watermark but which is
 * written after the run (a cycle longer than the lag) is therefore skipped by
 * every later run; no crash or write error is needed.
 *
 * The test asserts the correct behaviour (the late trace is counted) and is
 * marked `it.fails` while the defect is there, so the suite stays green. Real
 * OxigraphAdapter and real ProceduralMemory, explicit times, no sleeping.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtempSync } from 'fs';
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

describe('procedural traces stored after a consolidation run', () => {
  let store: TriplestoreAdapter;
  let pm: ProceduralMemory;

  beforeEach(async () => {
    store = createOxigraphTestAdapter();
    await store.initialize({
      backend: 'oxigraph', type: 'embedded',
      dataDir: mkdtempSync(join(tmpdir(), 'late-trace-')), port: 0, endpoint: '',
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

  it.fails('a trace stored late, with a tool start before the watermark, is counted by the next run', async () => {
    // The tool started at minute 3 (before the watermark at minute 5); its cycle
    // ended and stored the trace only after the run above.
    await pm.recordTrace(trace(3));
    await pm.consolidateIncremental({ until: at(20) });
    expect(await successCount(store)).toBe(2);
  });
});
