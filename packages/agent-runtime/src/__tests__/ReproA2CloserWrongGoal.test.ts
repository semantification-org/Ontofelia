import { describe, it, expect } from 'vitest';
import { OxigraphAdapter, GraphRegistry } from '@ontofelia/semantic-memory';
import type { TriplestoreAdapter, MessageEnvelope } from '@ontofelia/core';
import { CycleManager } from '../cognitive/CycleManager.js';
import { GoalStack, GOAL_TYPES, type Goal } from '../cognitive/GoalStack.js';
import type { PerceptionSource } from '../cognitive/Perception.js';

// Reproduction of a reported defect: a closing cue ("passt") closes the goal that
// was created last, even when the previous turn continued an older goal because
// the message overlapped its entities. The correct behaviour closes the goal the
// previous turn worked on.

const AGENT = 'ontofelia';
const COGT = 'urn:shared:ontology#cog/';
const ALICE = { id: 'alice', channelPrefix: 'webchat', isOwner: false };
const ZOE = 'urn:ontofelia:entity:zoe';
const ROME = 'urn:ontofelia:entity:rome';
const SESSION = 'a2-closer';

async function makeStore(): Promise<TriplestoreAdapter> {
  const store = new OxigraphAdapter();
  await store.initialize({
    backend: 'oxigraph',
    type: 'embedded',
    dataDir: `/tmp/repro-a2-${process.pid}-${Math.random().toString(16).slice(2)}`,
    port: 0,
    endpoint: '',
  });
  return store;
}

const envelope = (text: string): MessageEnvelope =>
  ({
    id: 'm1',
    channel: 'webchat',
    accountId: 'acc1',
    chatType: 'web',
    sender: ALICE,
    timestamp: new Date().toISOString(),
    text,
    mentions: [],
    attachments: [],
  }) as MessageEnvelope;

const aboutSource = (iris: string[]): PerceptionSource => ({
  entities: iris.map((iri, i) => ({ name: `E${i}${iri.slice(-3)}`, source: 'known' as const })),
  storedClaims: iris.map((iri, i) => ({
    subject: `E${i}${iri.slice(-3)}`,
    predicate: 'p',
    object: 'o',
    claimUri: `urn:claim:${i}`,
    subjectUri: iri,
  })),
});

describe('closing cue after a turn that continued an older goal', () => {
  it.fails('resolves the goal the previous turn worked on and leaves the newer open goal alone', async () => {
    const store = await makeStore();
    const registry = GraphRegistry.create([AGENT]);
    const errors: unknown[] = [];
    const cm = new CycleManager(store, registry, AGENT, (e) => errors.push(e), { awaitPersist: true });

    const turn = async (text: string, about: string[]) => {
      await cm.runCycle(
        envelope(text),
        async (_rt, prepareGoals, recordInbound, perceive) => {
          perceive(aboutSource(about));
          await recordInbound(SESSION);
          await prepareGoals(SESSION);
          return { text: 'ok', sessionId: SESSION };
        },
        (r) => r.sessionId,
        (r) => r.text,
        { goalsEnabled: true, episodicEnabled: true },
      );
      await new Promise((r) => setTimeout(r, 5)); // distinct creation instants
    };
    const real = async (): Promise<Goal[]> =>
      (await new GoalStack(store, registry, AGENT, SESSION).list()).filter((g) => g.goalType !== GOAL_TYPES.RespondToUser);

    await turn('what is oxigraph?', [ZOE]); // goal A, about Zoe
    await turn('what is Rome?', [ROME]); // goal B, about Rome, created after A
    const goals = await real();
    expect(goals).toHaveLength(2);
    const a = goals.find((g) => g.about?.includes(ZOE))!;
    const b = goals.find((g) => g.about?.includes(ROME))!;
    expect(Date.parse(a.createdAt) < Date.parse(b.createdAt)).toBe(true);

    await turn('what is her job?', [ZOE]); // overlaps A only: the cycle continues A

    // Precondition: the third turn worked on A. Its response-sent episode names the
    // goal of the turn (partOfGoal); the three turns are told apart by time.
    const sent = await store.query(
      `SELECT ?when ?goal WHERE { GRAPH <urn:${AGENT}:cog:episodic> {
         ?e <${COGT}episodeType> "response-sent" ; <${COGT}occurredAt> ?when ; <${COGT}partOfGoal> ?goal } }`,
    );
    const byTime = (sent.bindings ?? []).map((x) => ({ when: x.when.value, goal: x.goal.value })).sort((x, y) => Date.parse(x.when) - Date.parse(y.when));
    expect(byTime, 'one response-sent episode per turn').toHaveLength(3);
    expect(byTime[2].goal, 'goal of the overlap turn (A expected)').toBe(a.uri);

    await turn('passt', []); // closing cue

    const after = await real();
    const aAfter = after.find((g) => g.uri === a.uri)!;
    const bAfter = after.find((g) => g.uri === b.uri)!;
    expect(errors).toEqual([]);
    expect.soft(aAfter.status, 'goal A (continued by the previous turn)').toBe('resolved');
    expect.soft(bAfter.status, 'goal B (newer, untouched)').toBe('active');
  });
});
