import { describe, it, expect, beforeEach } from 'vitest';
import { OxigraphAdapter, GraphRegistry, EpisodicMemory } from '@ontofelia/semantic-memory';
import type { TriplestoreAdapter } from '@ontofelia/core';
import { GoalStack } from '../cognitive/GoalStack.js';
import { CognitiveConfig } from '../cognitive/CognitiveConfig.js';
import { updateGoalStep } from '../cognitive/updateGoalStep.js';
import {
  InitiativeService,
  INITIATIVE_JOB_PREFIX,
  type InitiativeScheduler,
  type InitiativeSessionPort,
} from '../cognitive/InitiativeService.js';

// Reproduction of a reported defect: a goal that becomes blocked during its
// initiative run (or whose wake fires while it is blocked) loses its wake job,
// and setting it back to active does not register a new one. The correct
// behaviour is that an active goal with a future wake time has a wake job.

const AGENT = 'ontofelia';
const SCOPE = 'initiative';
const COGT = 'urn:shared:ontology#cog/';
const NOW = new Date('2026-06-01T12:00:00.000Z');

async function makeStore(): Promise<TriplestoreAdapter> {
  const store = new OxigraphAdapter();
  await store.initialize({
    backend: 'oxigraph',
    type: 'embedded',
    dataDir: `/tmp/repro-b3-${process.pid}-${Math.random().toString(16).slice(2)}`,
    port: 0,
    endpoint: '',
  });
  return store;
}

class FakeScheduler implements InitiativeScheduler {
  jobs: Array<{ id: string; name: string; runAt: string; status: string }> = [];
  private seq = 0;
  async addOneTimeJob(job: { name: string; runAt: string; agentId: string; prompt: string }) {
    const id = `job-${++this.seq}`;
    this.jobs.push({ id, name: job.name, runAt: job.runAt, status: 'pending' });
    return { id };
  }
  async removeJob(id: string): Promise<boolean> {
    const i = this.jobs.findIndex((j) => j.id === id);
    if (i >= 0) {
      this.jobs.splice(i, 1);
      return true;
    }
    return false;
  }
  listOneTimeJobs() {
    return this.jobs;
  }
}

class FakeSessionPort implements InitiativeSessionPort {
  async resolveGoalSession(goalKey: string): Promise<string> {
    return `initiative:${goalKey}`;
  }
  async archiveGoalSession(): Promise<void> {}
}

describe('wake job of a goal that was blocked and is active again', () => {
  let store: TriplestoreAdapter;
  let registry: GraphRegistry;
  let gs: GoalStack;
  let scheduler: FakeScheduler;
  let svc: InitiativeService;
  let onDispatch: (goalUri: string) => Promise<void>;
  let currentGoal: string;

  const jobsOf = (goalUri: string) =>
    scheduler.jobs.filter((j) => j.name === `${INITIATIVE_JOB_PREFIX}${goalUri}` && j.status === 'pending');
  const step = (goal: string, over: { status: string; blockedReason?: string }) =>
    updateGoalStep(
      { goalStack: new GoalStack(store, registry, AGENT, SCOPE), now: NOW },
      { sessionId: SCOPE, goal, ...over },
    );

  beforeEach(async () => {
    store = await makeStore();
    registry = GraphRegistry.create([AGENT]);
    const cfg = new CognitiveConfig(store, AGENT);
    await cfg.setInitiativeEnabled(true);
    gs = new GoalStack(store, registry, AGENT, SCOPE);
    scheduler = new FakeScheduler();
    const mandate = await new EpisodicMemory(store, AGENT).append({
      episodeType: 'message-received',
      actor: 'urn:entity:agent-sender:owner',
      actorIsOwner: true,
      payload: 'keep working on this and report when done',
      occurredAt: new Date('2026-05-01T00:00:00.000Z'),
    });
    onDispatch = async () => {};
    svc = new InitiativeService({
      triplestore: store,
      registry,
      agentId: AGENT,
      scheduler,
      cognitiveConfig: cfg,
      dispatch: async () => onDispatch(currentGoal),
      session: new FakeSessionPort(),
      clock: () => new Date(NOW),
    });
    // A recurring goal whose wake is due now; running it rolls the wake 2 h ahead.
    currentGoal = await gs.push({
      goalType: `${COGT}AnswerQuestion`,
      goalLabel: 'keep working',
      priority: 0.7,
      mandatedBy: mandate,
      wakeAt: new Date('2026-06-01T00:00:00.000Z'),
      wakeEvery: 'PT2H',
    });
  });

  it('control: a run that leaves the goal active registers the next wake job', async () => {
    const out = await svc.onWake(currentGoal);
    expect(out).toEqual({ ran: true, reason: 'dispatched' });
    expect((await gs.get(currentGoal))!.status).toBe('active');
    expect(jobsOf(currentGoal)).toHaveLength(1);
  });

  it.fails('(a) blocked during its run, then active again: the goal with a future wake time has a wake job', async () => {
    onDispatch = async (uri) => {
      const res = await step(uri, { status: 'blocked', blockedReason: 'waiting for access' });
      expect(res.ok).toBe(true);
    };
    expect(await svc.onWake(currentGoal)).toEqual({ ran: true, reason: 'dispatched' });
    expect((await gs.get(currentGoal))!.status).toBe('blocked');

    expect((await step(currentGoal, { status: 'active' })).ok).toBe(true);
    const goal = (await gs.get(currentGoal))!;
    expect(goal.status).toBe('active');
    expect(Date.parse(goal.wakeAt!), 'wakeAt is in the future').toBeGreaterThan(NOW.getTime());
    expect(jobsOf(currentGoal), 'pending wake jobs for the active goal').toHaveLength(1);
  });

  it.fails('(b) its wake fires while it is blocked, then active again: the goal with a future wake time has a wake job', async () => {
    // A job exists for the goal; the goal is blocked; the job fires (the scheduler drops it).
    await svc.registerGoalWake((await gs.get(currentGoal))!);
    expect(jobsOf(currentGoal)).toHaveLength(1);
    expect((await step(currentGoal, { status: 'blocked', blockedReason: 'waiting for access' })).ok).toBe(true);
    scheduler.jobs.length = 0;
    expect(await svc.onWake(currentGoal)).toEqual({ ran: false, reason: 'goal-inactive' });

    expect((await step(currentGoal, { status: 'active' })).ok).toBe(true);
    const goal = (await gs.get(currentGoal))!;
    expect(goal.status).toBe('active');
    expect(goal.wakeAt, 'wakeAt is still set').toBeDefined();
    expect(jobsOf(currentGoal), 'pending wake jobs for the active goal').toHaveLength(1);
  });
});
