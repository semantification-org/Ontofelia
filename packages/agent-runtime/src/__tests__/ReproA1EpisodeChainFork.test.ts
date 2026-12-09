import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OxigraphAdapter, GraphRegistry } from '@ontofelia/semantic-memory';
import type { TriplestoreAdapter, MessageEnvelope } from '@ontofelia/core';
import { CycleManager } from '../cognitive/CycleManager.js';

// Regression guard: with the default (non-awaited) persist, the inbound episode
// of a later turn must not be appended while an earlier turn's episodes are still
// queued. Otherwise the earlier response chains to the later inbound episode and
// the `precededBy` chain forks. One session must keep one linear chain.

const AGENT = 'ontofelia';
const COGT = 'urn:shared:ontology#cog/';
const SESSION = 'a1-fork';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function makeStore(): Promise<TriplestoreAdapter> {
  const store = new OxigraphAdapter();
  const dataDir = await mkdtemp(join(tmpdir(), 'chain-fork-'));
  dirs.push(dataDir);
  await store.initialize({
    backend: 'oxigraph',
    type: 'embedded',
    dataDir,
    port: 0,
    endpoint: '',
  });
  return store;
}

function envelope(text: string): MessageEnvelope {
  return {
    id: 'm',
    channel: 'webchat',
    accountId: 'acc',
    chatType: 'web',
    sender: { id: 'user:owner', channelPrefix: 'webchat', isOwner: true },
    timestamp: new Date().toISOString(),
    text,
    mentions: [],
    attachments: [],
  };
}

interface Ep {
  uri: string;
  id: string;
  type: string;
  payload: string;
  prev?: string;
}

async function episodes(store: TriplestoreAdapter): Promise<Ep[]> {
  const r = await store.query(
    `SELECT ?e ?id ?type ?p ?prev WHERE { GRAPH <urn:ontofelia:cog:episodic> {
       ?e <${COGT}sessionId> "${SESSION}" ; <${COGT}episodeId> ?id ; <${COGT}episodeType> ?type ; <${COGT}payload> ?p .
       OPTIONAL { ?e <${COGT}precededBy> ?prev } } }`,
  );
  return (r.bindings ?? []).map((b) => ({
    uri: b.e.value,
    id: b.id.value,
    type: b.type.value,
    payload: b.p.value,
    ...(b.prev ? { prev: b.prev.value } : {}),
  }));
}

describe('episode chain across two turns with the default persist mode', () => {
  it('walking back from the newest episode visits both turns in order, and no two episodes share a predecessor', async () => {
    const raw = await makeStore();
    // Hold the cycle-record write of the persist job: it is the first write of
    // a job, so while it is held the whole job (and its response episode) is queued.
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const store = new Proxy(raw, {
      get(target, prop, recv) {
        if (prop === 'update') {
          return async (sparql: string) => {
            if (sparql.includes('cog:cycles:')) await gate;
            await target.update(sparql);
          };
        }
        const v = Reflect.get(target, prop, recv);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const errors: unknown[] = [];
    const cm = new CycleManager(store, GraphRegistry.create([AGENT]), AGENT, (e) => errors.push(e));

    const turn = (text: string, reply: string) =>
      cm.runCycle(
        envelope(text),
        async (_t, prepareGoals, recordInbound) => {
          await prepareGoals(SESSION);
          await recordInbound(SESSION);
          return { text: reply, sessionId: SESSION };
        },
        (r) => r.sessionId,
        (r) => r.text,
      );

    await turn('first question', 'first answer');
    // Turn A has returned; its persist job is still queued behind the held write.
    expect((await episodes(raw)).map((e) => e.payload)).toEqual(['first question']);
    await new Promise((r) => setTimeout(r, 5)); // distinct millisecond for B's start
    await turn('second question', 'second answer');

    release();
    await cm.flushPending();
    expect(errors).toEqual([]);

    const eps = await episodes(raw);
    expect(eps.map((e) => e.payload).sort()).toEqual(
      ['first answer', 'first question', 'second answer', 'second question'].sort(),
    );

    // Walk back from the newest episode of the session.
    const byUri = new Map(eps.map((e) => [e.uri, e]));
    const newest = [...eps].sort((a, b) => (a.id < b.id ? 1 : -1))[0];
    const visited: string[] = [];
    for (let cur: Ep | undefined = newest; cur; cur = cur.prev ? byUri.get(cur.prev) : undefined) {
      visited.unshift(cur.payload);
    }
    expect.soft(visited, 'backward chain from the newest episode').toEqual([
      'first question',
      'first answer',
      'second question',
      'second answer',
    ]);

    const preds = eps.filter((e) => e.prev).map((e) => e.prev);
    expect.soft(new Set(preds).size, 'distinct precededBy values').toBe(preds.length);
  });

  it('three turns in quick succession form one linear chain of six episodes', async () => {
    const raw = await makeStore();
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const store = new Proxy(raw, {
      get(target, prop, recv) {
        if (prop === 'update') {
          return async (sparql: string) => {
            if (sparql.includes('cog:cycles:')) await gate;
            await target.update(sparql);
          };
        }
        const v = Reflect.get(target, prop, recv);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const errors: unknown[] = [];
    const cm = new CycleManager(store, GraphRegistry.create([AGENT]), AGENT, (e) => errors.push(e));
    const turn = (text: string, reply: string) =>
      cm.runCycle(
        envelope(text),
        async (_t, prepareGoals, recordInbound) => {
          await prepareGoals(SESSION);
          await recordInbound(SESSION);
          return { text: reply, sessionId: SESSION };
        },
        (r) => r.sessionId,
        (r) => r.text,
      );
    for (const n of ['one', 'two', 'three']) {
      await turn(`q ${n}`, `a ${n}`);
      await new Promise((r) => setTimeout(r, 5));
    }
    release();
    await cm.flushPending();
    expect(errors).toEqual([]);

    const eps = await episodes(raw);
    expect(eps).toHaveLength(6);
    expect(eps.filter((e) => !e.prev)).toHaveLength(1);
    const byUri = new Map(eps.map((e) => [e.uri, e]));
    const newest = [...eps].sort((a, b) => (a.id < b.id ? 1 : -1))[0];
    const visited: string[] = [];
    for (let cur: Ep | undefined = newest; cur; cur = cur.prev ? byUri.get(cur.prev) : undefined) {
      visited.unshift(cur.payload);
    }
    expect(visited).toEqual(['q one', 'a one', 'q two', 'a two', 'q three', 'a three']);
    const preds = eps.filter((e) => e.prev).map((e) => e.prev);
    expect(new Set(preds).size).toBe(preds.length);
  });
});
