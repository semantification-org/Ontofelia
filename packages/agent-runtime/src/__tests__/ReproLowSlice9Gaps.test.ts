import { describe, it, expect, afterEach } from 'vitest';
import type {
  ChatRequest, ChatResponse, ProviderAdapter, StreamEvent, TriplestoreAdapter,
} from '@ontofelia/core';
import { GraphUriResolver } from '@ontofelia/semantic-memory';
import {
  AGENT, ALICE, COGT, cleanup, envelope, type Hold, makeEnv, rows, send, seedSkillAndSelf, stream, type Env, type Probe,
} from './promptHarness.js';
import { bootFreshInstall } from './freshInstall.js';
import {
  canonicalQuads, makeStore, runScenario, scenarioTurns, type ScenarioTurn,
} from './persistScenario.js';

// Sharper tests for confirmed review test gaps; each one kills a mutant the original test lets through.
//   1  Privacy: the original two-user tests look at the system prompt only, under the one global
//      session. Here the whole request of every provider call is searched, under the per-peer scope.
//   2  Live prompt: the original shows "nothing new is awaited" on the first turn only. Here the
//      second turn runs while the first turn's queued writes are held back.
//   3  Persist scenario: the normaliser turns ids and dates inside literals into a placeholder, so the
//      golden comparison cannot see them. Here the raw store is read.

const USAGE = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
const ANSWER = 'Here is what I know.';
const NO_FACTS = JSON.stringify({ facts: [], proposals: [], confidence: 'high' });

const made: Env[] = [];
afterEach(async () => {
  await cleanup(made);
  made.length = 0;
});

// ---------------------------------------------------------------------------
// 1. Two users, whole requests
// ---------------------------------------------------------------------------

const BOB = { id: 'bob', channelPrefix: 'webchat', isOwner: false } as typeof ALICE;
const ZOE = 'urn:ontofelia:entity:custom-zoe-7';

interface Seen { turn: string; streamed: boolean; tools: boolean; json: string }

/** Keeps the complete request of every provider call (parser calls without tools included), tagged with the running turn. */
function recording(seen: Seen[], turn: { current: string }): (probe: Probe) => ProviderAdapter {
  return (probe) => ({
    name: 'stub',
    async initialize() {},
    async healthCheck() { return { healthy: true, component: 'stub', checkedAt: new Date().toISOString() }; },
    async chat(r: ChatRequest): Promise<ChatResponse> {
      seen.push({ turn: turn.current, streamed: false, tools: !!r.tools, json: JSON.stringify(r) });
      if (!r.tools) return { id: 'p', content: NO_FACTS, finishReason: 'stop', toolCalls: [], usage: USAGE };
      probe.answers.push({ system: '', writesBefore: probe.writes() });
      return { id: 'a', content: ANSWER, finishReason: 'stop', toolCalls: [], usage: USAGE };
    },
    async *chatStream(r: ChatRequest): AsyncIterable<StreamEvent> {
      seen.push({ turn: turn.current, streamed: true, tools: !!r.tools, json: JSON.stringify(r) });
      probe.answers.push({ system: '', writesBefore: probe.writes() });
      yield { type: 'text_delta', content: ANSWER } as StreamEvent;
      yield { type: 'done', response: { id: 'r', content: ANSWER, finishReason: 'stop', toolCalls: [], usage: USAGE } } as StreamEvent;
    },
  });
}

async function twoUsers(scope: 'main' | 'per-channel-peer', how: typeof send | typeof stream, tag: string) {
  const seen: Seen[] = [];
  const turn = { current: '' };
  const e = await makeEnv({
    sessionScope: scope,
    provider: recording(seen, turn),
    tools: [{ name: 'searchKb' }],
    seed: async ({ store }) => {
      await bootFreshInstall(store);
      await seedSkillAndSelf(store);
      await store.update(`INSERT DATA { GRAPH <${GraphUriResolver.getWorldviewGraph(AGENT)}> {
        <${ZOE}> a <urn:shared:ontology#Person> ; <http://www.w3.org/2000/01/rdf-schema#label> "Zoe" . } }`);
    },
  });
  made.push(e);
  const aliceMark = `ALICE-MARK-${tag}-q7x3`;
  const bobMark = `BOB-MARK-${tag}-m2k9`;
  turn.current = 'alice1';
  await how(e, `Alice here: Zoe is my sister (${aliceMark})`, ALICE);
  turn.current = 'bob';
  await how(e, `Bob here: Zoe owes me forty dollars (${bobMark})`, BOB);
  turn.current = 'alice2';
  await how(e, 'What do you know about Zoe?', ALICE);
  return { seen, aliceMark, bobMark };
}

describe('two users: the whole request of every provider call', () => {
  for (const [name, how] of [['plain', send], ['streamed', stream]] as const) {
    it(`per-channel-peer (the gateway default): no marker of one user in any request made for the other (${name})`, async () => {
      const { seen, aliceMark, bobMark } = await twoUsers('per-channel-peer', how, `pcp-${name}`);
      const of = (t: string) => seen.filter((s) => s.turn === t);
      // The controls: every turn made calls (the answer call and, plain, the parser), and the search sees the full request.
      expect(of('alice1').some((s) => s.tools)).toBe(true);
      expect(of('bob').some((s) => s.tools)).toBe(true);
      expect(of('alice2').some((s) => s.tools)).toBe(true);
      if (how === send) expect(seen.some((s) => !s.tools)).toBe(true); // the parser calls are among them
      expect(of('alice1').every((s) => s.json.includes(aliceMark))).toBe(true);
      expect(of('bob').every((s) => s.json.includes(bobMark))).toBe(true);
      // Alice's marker does reach Alice's own later request (history or recall), so a leak would be found the same way.
      expect(of('alice2').some((s) => s.json.includes(aliceMark))).toBe(true);
      // The privacy claim, in both directions, over every call.
      for (const s of of('bob')) expect(s.json, `bob ${s.streamed ? 'stream' : 'chat'} call`).not.toContain(aliceMark);
      for (const s of [...of('alice1'), ...of('alice2')]) expect(s.json, 'alice call').not.toContain(bobMark);
    }, 30_000);

    it(`main (one global session, documented): Alice's marker is in Bob's history but not in his system prompt (${name})`, async () => {
      // sessionPolicy.scope 'main' means one session for everybody (docs/configuration.md): Bob's request
      // carries the earlier messages of that session. That is the documented shared session, not a leak.
      // What stays per user is the cognitive layer: recalled episodes and the system prompt.
      const { seen, aliceMark } = await twoUsers('main', how, `main-${name}`);
      const bobCalls = seen.filter((s) => s.turn === 'bob');
      expect(bobCalls.some((s) => s.tools)).toBe(true);
      const answer = bobCalls.filter((s) => s.tools).at(-1)!;
      const req = JSON.parse(answer.json) as ChatRequest;
      expect(req.messages[0].role).toBe('system');
      expect(String(req.messages[0].content)).not.toContain(aliceMark);
      expect(req.messages.slice(1).some((m) => JSON.stringify(m).includes(aliceMark))).toBe(true);
    }, 30_000);
  }
});

// ---------------------------------------------------------------------------
// 2. Live prompt: nothing of the previous turn's queue is awaited before the answer call
// ---------------------------------------------------------------------------

const CYCLE = ['flagCycleManager', 'flagEpisodicMemory', 'flagGoalStack', 'flagProceduralMemory', 'flagSelfModelQuery', 'flagEpisodicRecall'];
const timeout = (ms: number) => new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), ms));
const GENEROUS = 20_000;

/** Two turns of one session; the writes queued after the first answer are held back until `release`. */
async function heldSecondTurn(extra: string[], withHold: boolean) {
  const reached: Array<() => void> = [];
  const answerReached = [new Promise<void>((r) => reached.push(r)), new Promise<void>((r) => reached.push(r))];
  const readsAtAnswer: number[] = [];
  const queriesAtAnswer: string[][] = [];
  let hold: Hold | undefined;
  let n = 0;
  const provider = (probe: Probe): ProviderAdapter => ({
    name: 'stub',
    async initialize() {},
    async healthCheck() { return { healthy: true, component: 'stub', checkedAt: new Date().toISOString() }; },
    async chat(r: ChatRequest): Promise<ChatResponse> {
      if (!r.tools) return { id: 'p', content: NO_FACTS, finishReason: 'stop', toolCalls: [], usage: USAGE };
      probe.answers.push({ system: typeof r.messages[0].content === 'string' ? r.messages[0].content : '', writesBefore: probe.writes() });
      readsAtAnswer.push(e.queries.length);
      queriesAtAnswer.push([...e.queries]);
      if (n === 0 && withHold) hold = e.hold(); // from here on the first turn's queued persist waits
      reached[n++]();
      return { id: 'a', content: ANSWER, finishReason: 'stop', toolCalls: [], usage: USAGE };
    },
    async *chatStream(): AsyncIterable<StreamEvent> {
      throw new Error('not used');
    },
  });
  const e: Env = await makeEnv({
    flags: [...CYCLE, ...extra], provider, tools: [{ name: 'searchKb' }],
    seed: async ({ store }) => { await seedSkillAndSelf(store); },
  });
  made.push(e);
  const env = e;
  const pending = async () => rows(env.store, `SELECT ?x WHERE { GRAPH ?g { ?x <${COGT}episodeType> "response-sent" } }`);
  const first = await Promise.race([env.runtime.handleMessage(envelope('what is oxigraph?')), timeout(GENEROUS)]);
  // The first turn's queue has issued its first write by now and it waits; later writes (turn two's own) pass.
  if (hold) {
    for (let i = 0; i < 400 && hold.held() === 0; i++) await new Promise((r) => setTimeout(r, 10)); // setup only, not evidence
    hold.passNew();
  }
  const afterFirst = { updates: env.updates.length, responseEpisodes: (await pending()).length, readsAtFirstAnswer: readsAtAnswer[0] };
  const queriesAfterFirst = env.queries.length;
  const secondRun = env.runtime.handleMessage(envelope('and what is a triple store?'));
  const second = await Promise.race([answerReached[1].then(() => 'answer-call' as const), timeout(GENEROUS)]);
  const heldNow = { updates: env.updates.length, responseEpisodes: (await pending()).length };
  const heldWrites = hold?.held() ?? 0;
  hold?.release();
  await secondRun;
  return {
    e: env, first, second, afterFirst, heldNow, heldWrites,
    readsBeforeSecondAnswer: readsAtAnswer[1] - queriesAfterFirst,
    extraQueries: queriesAtAnswer[1].slice(queriesAfterFirst),
  };
}

describe('live prompt: the second turn does not wait for the queued writes of the first', () => {
  it('the second answer call is reached while every write queued after the first answer is still held', async () => {
    const r = await heldSecondTurn(['flagWorkingMemoryPrompt'], true);
    expect(r.first).not.toBe('timeout');
    // The hold really holds: the first turn's response episode is not in the store while the second turn runs.
    expect(r.afterFirst.responseEpisodes).toBe(0);
    expect(r.heldNow.responseEpisodes).toBe(0);
    // The claim: the provider's answer call of turn two is reached before the release.
    expect(r.second).toBe('answer-call');
    // After the release everything lands.
    await (r.e.runtime as unknown as { cycleManager: { flushPending(): Promise<void> } }).cycleManager.flushPending();
    expect((await rows(r.e.store, `SELECT ?x WHERE { GRAPH ?g { ?x <${COGT}episodeType> "response-sent" } }`)).length).toBeGreaterThanOrEqual(2);
  }, 60_000);

  it('live mode adds one bounded carried-entries read of the previous cycle and a few single-row setting reads before the answer call of turn two, nothing else', async () => {
    const off = await heldSecondTurn([], false);
    const live = await heldSecondTurn(['flagWorkingMemoryPrompt'], false);
    // Measured: the reads that reach the store between the start of turn two and its answer call, compared as texts
    // (ids and dates replaced), so that a read replaced by another one of the same count is seen too.
    const nz = (q: string) => q.replace(/\s+/g, ' ')
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'U').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'T');
    const tally = (qs: string[]) => qs.map(nz).reduce((m, q) => m.set(q, (m.get(q) ?? 0) + 1), new Map<string, number>());
    const lo = tally(live.extraQueries);
    const of = tally(off.extraQueries);
    const delta = new Map<string, number>();
    for (const k of new Set([...lo.keys(), ...of.keys()])) {
      const d = (lo.get(k) ?? 0) - (of.get(k) ?? 0);
      if (d !== 0) delta.set(k, d);
    }
    const carried = (q: string) => q.includes('FILTER(BOUND(?carryForward) && ?carryForward = true)');
    const setting = (q: string) => /^ ?SELECT \?v WHERE \{ GRAPH <urn:ontofelia:setup> \{ <urn:ontofelia:setup:cognitive> <[^>]+> \?v \} \} LIMIT 1$/.test(q);
    // The one working-memory read: only live makes it, once, with a row limit.
    expect(off.extraQueries.filter(carried)).toHaveLength(0);
    const carriedLive = live.extraQueries.filter(carried);
    expect(carriedLive).toHaveLength(1);
    expect(carriedLive[0]).toMatch(/LIMIT 20\b/);
    expect(delta.get(nz(carriedLive[0]))).toBe(1);
    // The rest: single-row reads of the prompt settings (live reads four more, and no longer the shadow flag).
    const rest = [...delta].filter(([q]) => q !== nz(carriedLive[0]));
    expect(rest.every(([q]) => setting(q))).toBe(true);
    const key = (q: string) => q.match(/cog\/(\w+)> \?v/)![1];
    expect(rest.map(([q, d]) => `${d > 0 ? '+' : '-'}${key(q)}`).sort()).toEqual(
      ['+promptTokenCap', '+recalledTokenCap', '+salienceThreshold', '+unknownNudgeAllUsers', '-flagPromptShadow'],
    );
    expect(live.readsBeforeSecondAnswer - off.readsBeforeSecondAnswer).toBe(4);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// 3. Persist scenario: ids and dates inside literals, read from the raw store
// ---------------------------------------------------------------------------

const DATE_TEXT = 'We meet at 2026-11-03T09:30:00.000Z, ticket 0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d, thanks';

async function scenarioStore(): Promise<{ store: TriplestoreAdapter; errors: unknown[] }> {
  const errors: unknown[] = [];
  const store = await makeStore();
  const turns: ScenarioTurn[] = [...scenarioTurns(), { text: DATE_TEXT, session: 'sH', options: { ...scenarioTurns()[0].options } }];
  await runScenario(store, (err) => errors.push(err), turns);
  return { store, errors };
}

describe('persist scenario: the raw store, where the normaliser cannot look', () => {
  it('cycleId literals are distinct per cycle, and every record that carries one names an existing cycle of its own session', async () => {
    const { store, errors } = await scenarioStore();
    expect(errors).toEqual([]);
    const cycles = await rows(store, `SELECT ?c ?id ?s WHERE { GRAPH ?g { ?c a <${COGT}Cycle> ; <${COGT}cycleId> ?id ; <${COGT}sessionId> ?s } }`);
    const turns = scenarioTurns().length + 1;
    expect(cycles).toHaveLength(turns);
    const ids = cycles.map((r) => r.id.value);
    expect(new Set(ids).size).toBe(turns); // one per cycle, none repeated
    for (const r of cycles) expect(r.c.value.endsWith(`:${r.id.value}`)).toBe(true); // the literal is the IRI's own id
    const sessionOf = new Map(cycles.map((r) => [r.id.value, r.s.value]));
    const carrying = await rows(store, `SELECT ?x ?id ?s WHERE { GRAPH ?g { ?x <${COGT}cycleId> ?id . OPTIONAL { ?x <${COGT}sessionId> ?s } } }`);
    expect(carrying.length).toBeGreaterThan(cycles.length); // episodes, traces and markers carry it too
    for (const r of carrying) {
      expect(sessionOf.has(r.id.value), `record ${r.x.value} names unknown cycle ${r.id.value}`).toBe(true);
      if (r.s) expect(r.s.value, `record ${r.x.value}`).toBe(sessionOf.get(r.id.value));
    }
    // Every cycle is named by at least one record besides itself, so no id is a leftover.
    const cycleIris = new Set(cycles.map((r) => r.c.value));
    const named = new Set(carrying.filter((r) => !cycleIris.has(r.x.value)).map((r) => r.id.value));
    expect(named.size).toBe(turns);
  }, 60_000);

  it('a payload text with an ISO date and a UUID comes back from the store unchanged', async () => {
    const { store } = await scenarioStore();
    const got = await rows(store, `SELECT ?p WHERE { GRAPH ?g { ?x <${COGT}payload> ?p } }`);
    const hits = got.map((r) => r.p.value).filter((p) => p.includes('We meet at'));
    expect(hits.length).toBeGreaterThan(0);
    for (const p of hits) expect(p).toContain(DATE_TEXT);
    expect(hits.some((p) => p.includes('2026-11-03T09:30:00.000Z'))).toBe(true);
  }, 60_000);

  it('documents the blind spot: two dumps that differ only in a date or an id inside a literal are equal for canonicalQuads', () => {
    const quad = (text: string, id: string) =>
      `<urn:a:ep:1> <${COGT}payload> "${text}" <urn:g> .\n<urn:a:ep:1> <${COGT}cycleId> "${id}" <urn:g> .\n`;
    const one = quad('meet at 2026-11-03T09:30:00.000Z', 'cyc-0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d');
    const two = quad('meet at 2031-01-01T00:00:00.000Z', 'cyc-ffffffff-ffff-4fff-8fff-ffffffffffff');
    expect(one).not.toBe(two);
    expect(canonicalQuads(one)).toEqual(canonicalQuads(two)); // the golden comparison cannot see either difference
    // Control: a difference outside the generated parts is seen.
    expect(canonicalQuads(quad('meet at noon', 'cyc-ffffffff-ffff-4fff-8fff-ffffffffffff'))).not.toEqual(canonicalQuads(two));
  });
});
