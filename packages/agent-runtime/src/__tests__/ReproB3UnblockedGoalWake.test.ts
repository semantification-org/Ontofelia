import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OxigraphAdapter, GraphRegistry, EpisodicMemory } from '@ontofelia/semantic-memory';
import type { TriplestoreAdapter } from '@ontofelia/core';
import { GoalStack, type Goal } from '../cognitive/GoalStack.js';
import { CognitiveConfig } from '../cognitive/CognitiveConfig.js';
import { updateGoalStep } from '../cognitive/updateGoalStep.js';
import {
  InitiativeService,
  INITIATIVE_JOB_PREFIX,
  type InitiativeScheduler,
  type InitiativeSessionPort,
} from '../cognitive/InitiativeService.js';

// Regression guard: a goal that becomes blocked during its initiative run (or
// whose wake fires while it is blocked) loses its wake job. Setting it back to
// active must register a new one, exactly once, and only for a goal that has a
// valid mandate and a wake. The `step` helper passes the same wake registration
// the gateway wires into `updateGoalStep` (`InitiativeService.registerGoalWake`).

const AGENT = 'ontofelia';
const SCOPE = 'initiative';
const COGT = 'urn:shared:ontology#cog/';
const NOW = new Date('2026-06-01T12:00:00.000Z');

const tmpDirs: string[] = [];

async function makeStore(): Promise<TriplestoreAdapter> {
  const dir = await mkdtemp(join(tmpdir(), 'wake-unblock-'));
  tmpDirs.push(dir);
  const store = new OxigraphAdapter();
  await store.initialize({
    backend: 'oxigraph',
    type: 'embedded',
    dataDir: dir,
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
  let registerWake: ((g: Goal) => Promise<void>) | undefined;
  const step = (goal: string, over: { status: string; blockedReason?: string }) =>
    updateGoalStep(
      { goalStack: new GoalStack(store, registry, AGENT, SCOPE), now: NOW, registerWake },
      { sessionId: SCOPE, goal, ...over },
    );
  afterEach(async () => {
    await Promise.all(tmpDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  beforeEach(async () => {
    store = await makeStore();
    registry = GraphRegistry.create([AGENT]);
    const cfg = new CognitiveConfig(store, AGENT);
    // Initiative runs only with the cognitive layer on (the cycle switch gates every wake).
    await cfg.setCycleManagerEnabled(true);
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
    registerWake = undefined;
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
    registerWake = (g) => svc.registerGoalWake(g);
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

  it('(a) blocked during its run, then active again: the goal with a future wake time has a wake job', async () => {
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

  it('(b) its wake fires while it is blocked, then active again: the goal with a future wake time has a wake job', async () => {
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
  it('reactivating twice leaves exactly one pending job', async () => {
    await svc.registerGoalWake((await gs.get(currentGoal))!);
    for (let i = 0; i < 2; i++) {
      expect((await step(currentGoal, { status: 'blocked', blockedReason: 'waiting' })).ok).toBe(true);
      expect((await step(currentGoal, { status: 'active' })).ok).toBe(true);
    }
    expect(jobsOf(currentGoal)).toHaveLength(1);
  });

  it('a goal without a wake gets no job on reactivation', async () => {
    const goal = (await gs.get(currentGoal))!;
    const bare = await gs.push({
      goalType: `${COGT}AnswerQuestion`,
      goalLabel: 'no wake',
      priority: 0.5,
      mandatedBy: goal.mandatedBy,
    });
    expect((await step(bare, { status: 'blocked', blockedReason: 'waiting' })).ok).toBe(true);
    expect((await step(bare, { status: 'active' })).ok).toBe(true);
    expect(jobsOf(bare)).toHaveLength(0);
  });

  it('a goal without a mandate gets no job on reactivation', async () => {
    const bare = await gs.push({
      goalType: `${COGT}AnswerQuestion`,
      goalLabel: 'no mandate',
      priority: 0.5,
      wakeAt: new Date('2026-06-02T00:00:00.000Z'),
    });
    expect((await step(bare, { status: 'blocked', blockedReason: 'waiting' })).ok).toBe(true);
    expect((await step(bare, { status: 'active' })).ok).toBe(true);
    expect(jobsOf(bare)).toHaveLength(0);
  });

  it('a registration that throws still returns ok for the status change', async () => {
    registerWake = async () => {
      throw new Error('scheduler down');
    };
    expect((await step(currentGoal, { status: 'blocked', blockedReason: 'waiting' })).ok).toBe(true);
    const res = await step(currentGoal, { status: 'active' });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.warning).toContain('scheduler down');
    expect((await gs.get(currentGoal))!.status).toBe('active');
  });

  it('a goal that was never blocked is not re-registered by an active status write', async () => {
    registerWake = async () => {
      throw new Error('must not be called');
    };
    const res = await step(currentGoal, { status: 'active' });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.warning).toBeUndefined();
  });
});
