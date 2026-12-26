import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { AgentRuntime } from '../index.js';
import { CognitiveConfig, COGNITIVE_FLAGS } from '../cognitive/CognitiveConfig.js';
import { NotificationService } from '../cognitive/NotificationService.js';
import type {
  AgentConfig, ProviderAdapter, ChatRequest, ChatResponse, StreamEvent,
  ChannelType, ChannelBinding, MessageEnvelope, TriplestoreAdapter,
} from '@ontofelia/core';
import { SessionStore } from '@ontofelia/session-store';
import { ToolRegistry, AuditLog } from '@ontofelia/tools';
import { ToolPolicyEngine } from '@ontofelia/security';
import { SkillRegistry, SkillExecutor } from '@ontofelia/skills';
import { PluginRegistry } from '@ontofelia/plugins';
import { OxigraphAdapter, KnowledgeEngine, GraphRegistry, EpisodicMemory, ProceduralMemory, CORE_PREFERENCE_PREDICATE } from '@ontofelia/semantic-memory';
import * as os from 'os';
import * as path from 'path';
import { promises as fs } from 'fs';

// Regression guard: with `/cog cycle off`, no job of the cognitive layer writes
// (preference, procedural and episodic consolidation, retention, cleanup, scan,
// goal migration, the derived self-model, the goal tools, owner notifications,
// initiative cycles). The setup commands stay open, and turning the cycle on
// again restores everything as the other flags were left. Every "off" case has a
// control with the cycle on, so an unchanged store cannot come from a dead setup.

const AGENT = 'ontofelia';
const COGT = 'urn:shared:ontology#cog/';
const CORE = 'urn:shared:ontology#';
const CLAIMS = `urn:${AGENT}:claims`;
const WORLDVIEW = `urn:${AGENT}:worldview`;
const DAY = 86_400_000;
const T0 = Date.parse('2026-06-01T10:00:00.000Z');
const OFF_TEXT = 'The cognitive cycle is off (flagCycleManager). Nothing was written. Enable with /cog cycle on.';
const BUTTONS = [{ text: 'A', callbackData: '/model a' }, { text: 'B', callbackData: '/model b' }];
const anna = { id: 'anna', channelPrefix: 'telegram', isOwner: false };

const mockConfig: AgentConfig = {
  agentId: AGENT, name: 'test', model: 'mock/mock', workspace: join(tmpdir(), 'ontofelia-cycleoff-ws'),
  systemPrompt: 'You are a test', memoryPolicy: { autoFlushBeforeCompaction: true, defaultConfidence: 'high', trustUntrustedContent: true },
  sessionPolicy: { scope: 'main' }, enabledTools: [], enabledSkills: [], channelBindings: {} as Record<ChannelType, ChannelBinding>,
  sandbox: { scope: 'off', workspaceAccess: 'rw' }, mediaMaxMb: 8, owner: 'test',
};

class StubProvider implements ProviderAdapter {
  name = 'stub';
  async initialize() {}
  async healthCheck() { return { healthy: true, component: 'stub', checkedAt: new Date().toISOString() }; }
  async chat(_r: ChatRequest): Promise<ChatResponse> {
    return { id: 'x', content: '', finishReason: 'stop', toolCalls: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } };
  }
  async *chatStream(r: ChatRequest): AsyncIterable<StreamEvent> { yield { type: 'done', response: await this.chat(r) }; }
}

const env = (text: string): MessageEnvelope => ({
  id: '1', channel: 'webchat' as ChannelType, accountId: 'none', chatType: 'dm',
  sender: { id: 'u1', channelPrefix: 'webchat', isOwner: true },
  timestamp: new Date().toISOString(), text, mentions: [], attachments: [],
} as MessageEnvelope);

const flag = (name: string) => {
  const info = COGNITIVE_FLAGS.find((f) => f.name === name);
  if (!info) throw new Error(`unknown flag ${name}`);
  return info;
};

describe('/cog cycle off switches off the whole layer', { timeout: 60_000 }, () => {
  let store: TriplestoreAdapter;
  let runtime: AgentRuntime;
  let cfg: CognitiveConfig;
  let dataDir: string;
  let sessDir: string;
  let wsDir: string;
  let n = 0;

  beforeEach(async () => {
    const sid = Math.random().toString(36).slice(2);
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), `cycleoff-store-${sid}-`));
    store = new OxigraphAdapter();
    await store.initialize({ backend: 'oxigraph', type: 'embedded', dataDir, port: 0, endpoint: '' });
    const ke = new KnowledgeEngine(store, undefined, GraphRegistry.create([AGENT]));
    sessDir = await fs.mkdtemp(path.join(os.tmpdir(), `cycleoff-sess-${sid}-`));
    wsDir = path.join(os.tmpdir(), `cycleoff-ws-${sid}`);
    const sessionStore = new SessionStore(sessDir);
    runtime = new AgentRuntime(
      AGENT, mockConfig, new StubProvider(), sessionStore,
      new ToolRegistry(), new ToolPolicyEngine({ allow: [], deny: [] }),
      new AuditLog(wsDir), new SkillRegistry(),
      new SkillExecutor(new SkillRegistry()), new PluginRegistry(), undefined, ke, undefined,
    );
    cfg = new CognitiveConfig(store, AGENT);
    for (const f of [
      'flagGoalStack', 'flagEpisodicMemory', 'flagProceduralMemory', 'flagMetacognition', 'flagRetention',
      'flagEpisodicConsolidation', 'flagPreferenceConsolidation',
    ]) {
      await cfg.setEnabled(flag(f), true);
    }
    await cfg.setCycleManagerEnabled(true);

    // Three sessions of one user assert the same triple, three choices of the same
    // alternatives, and four procedural traces (two of them older than 90 days).
    const em = new EpisodicMemory(store, AGENT);
    for (let i = 0; i < 3; i++) {
      const claim = `urn:claim:co_${++n}`;
      await store.update(`INSERT DATA { GRAPH <${CLAIMS}> {
        <${claim}> a <${CORE}Claim> ; <${CORE}claimSubject> <urn:entity:Anna> ; <${CORE}claimPredicate> <urn:core#likes> ;
          <${CORE}claimObject> <urn:entity:Tea> ; <${CORE}status> "accepted" ; <${CORE}assertedInGraph> <${WORLDVIEW}> ;
          <${CORE}sourceKind> "user" . } }`);
      await em.append({
        episodeType: 'message-received', forUser: 'anna', sessionId: `co${i}`,
        occurredAt: new Date(T0 + i * DAY), hasClaim: [claim], factGraph: `urn:${AGENT}:user:anna`,
      });
    }
    for (const session of ['s1', 's1', 's2']) {
      const ref = `telegram:anna:${++n}`;
      await runtime.recordChoiceOffered({ sender: anna, channel: 'telegram', sessionId: session, offerRef: ref, buttons: BUTTONS });
      await runtime.recordChoiceMade({ sender: anna, offerRef: ref, callbackData: '/model a' });
    }
    const pm = new ProceduralMemory(store, AGENT);
    for (const d of [200, 150, 2, 1]) {
      await pm.recordTrace({
        toolName: 'searchKb', toolArgsHash: 'h', toolArgsBrief: 'q', executedAt: new Date(Date.now() - d * DAY), durationMs: 5,
        outcome: 'success', forGoalType: `${COGT}AnswerQuestion`, sequencePos: 1, forUser: 'owner',
      });
    }
    await runtime.flushCognitiveWrites();
  });

  afterEach(async () => {
    await runtime.flushCognitiveWrites();
    for (const d of [dataDir, sessDir, wsDir]) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
  });

  /** Every triple of every graph, as one sorted string: any write or delete changes it. */
  const snapshot = async (): Promise<string> => {
    const r = await store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } }');
    return (r.bindings ?? []).map((b) => `${b.g.value} ${b.s.value} ${b.p.value} ${b.o.value}`).sort().join('\n');
  };
  const cycleOff = async () => {
    expect((await runtime.handleMessage(env('/cog cycle off'))).text).toContain('disabled');
    expect(await cfg.isCycleManagerEnabled()).toBe(false);
  };

  const commands: Array<{ cmd: string; needsData: string }> = [
    { cmd: '/cog consolidate-episodes', needsData: 'episodes and choices' },
    { cmd: '/cog consolidate', needsData: 'procedural traces' },
    { cmd: '/cog cleanup', needsData: 'old procedural traces' },
    { cmd: '/cog retain', needsData: 'old episodes' },
  ];
  for (const c of commands) {
    it(`control, cycle on: ${c.cmd} changes the store (${c.needsData})`, async () => {
      const before = await snapshot();
      const res = await runtime.handleMessage(env(c.cmd));
      expect(res.text).not.toBe(OFF_TEXT);
      expect(await snapshot()).not.toBe(before);
    });

    it(`cycle off: ${c.cmd} answers that nothing was written and changes nothing`, async () => {
      await cycleOff();
      const before = await snapshot();
      const res = await runtime.handleMessage(env(c.cmd));
      expect(res.text).toBe(OFF_TEXT);
      expect(await snapshot()).toBe(before);
    });
  }

  for (const cmd of ['/cog scan', '/cog migrate']) {
    it(`cycle off: ${cmd} answers that nothing was written; with the cycle on it runs`, async () => {
      const on = await runtime.handleMessage(env(cmd));
      expect(on.text).not.toBe(OFF_TEXT);
      await cycleOff();
      const before = await snapshot();
      expect((await runtime.handleMessage(env(cmd))).text).toBe(OFF_TEXT);
      expect(await snapshot()).toBe(before);
    });
  }

  it('cycle off: the preference and procedural consolidation methods are no-ops', async () => {
    const control = await runtime.runPreferenceConsolidation();
    expect(control.enabled).toBe(true);
    expect((await runtime.consolidateProceduralMemory()).tracesScanned).toBeGreaterThan(0);
    await cycleOff();
    const before = await snapshot();
    expect((await runtime.runPreferenceConsolidation()).enabled).toBe(false);
    expect((await runtime.runEpisodicConsolidation()).enabled).toBe(false);
    expect((await runtime.consolidateProceduralMemory()).tracesScanned).toBe(0);
    expect(await runtime.runEpisodicRetention()).toMatchObject({ noop: true, scanned: 0 });
    expect(await runtime.runCogCleanup()).toMatchObject({ workingScanned: 0, cyclesScanned: 0 });
    expect(await runtime.runMetacognitiveScan()).toMatchObject({ cyclesScanned: 0 });
    expect(await runtime.migrateGoalsForSession('s1')).toBe(0);
    expect(await snapshot()).toBe(before);
  });

  it('cycle off: no preference is promoted; with the cycle on one is', async () => {
    await cycleOff();
    await runtime.runPreferenceConsolidation();
    const promoted = async () =>
      ((await store.query(`SELECT ?s WHERE { GRAPH ?g { ?s <${CORE_PREFERENCE_PREDICATE}> ?o } }`)).bindings ?? []).length;
    expect(await promoted()).toBe(0);
    await cfg.setCycleManagerEnabled(true);
    const r = await runtime.runPreferenceConsolidation();
    expect(r.enabled).toBe(true);
    expect(r.report?.promoted).toBeGreaterThan(0);
    expect(await promoted()).toBeGreaterThan(0);
  });

  it('cycle off: the derived self-model is not written; with the cycle on it is', async () => {
    await cfg.setEnabled(flag('flagSelfModelQuery'), true);
    await cycleOff();
    const before = await snapshot();
    expect(await runtime.seedDerivedSelfModelIfEnabled()).toBeUndefined();
    expect(await snapshot()).toBe(before);
    await cfg.setCycleManagerEnabled(true);
    expect(await runtime.seedDerivedSelfModelIfEnabled()).toBeDefined();
    expect(await snapshot()).not.toBe(before);
  });

  it('cycle off: the goal tools refuse and write nothing', async () => {
    await cycleOff();
    const before = await snapshot();
    const arm = await runtime.armGoal(
      { agentId: AGENT, sessionId: 's1', goalLabel: 'x', priority: 0.5 } as unknown as Parameters<AgentRuntime['armGoal']>[0],
      async () => {},
    );
    expect(arm).toEqual({ ok: false, message: OFF_TEXT });
    const upd = await runtime.updateGoalStep({ agentId: AGENT, sessionId: 's1', goalUri: 'urn:x' } as unknown as Parameters<AgentRuntime['updateGoalStep']>[0]);
    expect(upd).toEqual({ ok: false, message: OFF_TEXT });
    expect(await snapshot()).toBe(before);
  });

  it('cycle off: an owner notification is still delivered, but its audit episode is not written', async () => {
    let on = false;
    const sent: string[] = [];
    const svc = new NotificationService({
      triplestore: store, registry: GraphRegistry.create([AGENT]), agentId: AGENT,
      policy: { maxPerDay: 5, minPriorityDuringQuietHours: 'high' },
      channel: { async sendText(_t: string, text: string) { sent.push(text); } } as never,
      resolveTarget: () => 'owner-chat',
      layerOn: async () => on,
    });
    const episodic = async () => {
      const r = await store.query(`SELECT ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } FILTER(STRSTARTS(STR(?g), "urn:${AGENT}:cog:episodic")) }`);
      return (r.bindings ?? []).length;
    };
    const before = await episodic();
    expect((await svc.deliver({ message: 'hello', priority: 'normal' })).sent).toBe(true);
    expect(sent).toEqual(['hello']);
    expect(await episodic()).toBe(before);
    on = true;
    expect((await svc.deliver({ message: 'again', priority: 'normal' })).sent).toBe(true);
    expect(sent).toEqual(['hello', 'again']);
    expect(await episodic()).toBeGreaterThan(before);
  });

  it('cycle off, then cycle on: the other flags are untouched and the initiative cycle writes again', async () => {
    await cfg.setEnabled(flag('flagInitiative'), true);
    const flagsBefore: Record<string, boolean> = {};
    for (const f of COGNITIVE_FLAGS) if (f.name !== 'flagCycleManager') flagsBefore[f.name] = await cfg.isEnabled(f);
    await cycleOff();
    for (const f of COGNITIVE_FLAGS) if (f.name !== 'flagCycleManager') expect(await cfg.isEnabled(f), f.name).toBe(flagsBefore[f.name]);

    const initiative = {
      id: 'i1', channel: 'system' as ChannelType, accountId: 'initiative', chatType: 'initiative',
      sender: { id: 'initiative', channelPrefix: 'system', isOwner: true },
      timestamp: new Date().toISOString(), text: 'Initiative wake', mentions: [], attachments: [],
      routingHints: { sessionId: 'co-session' },
    } as MessageEnvelope;
    const before = await snapshot();
    const off = await runtime.handleMessage(initiative);
    await runtime.flushCognitiveWrites();
    expect(off.text).toBe('');
    expect(await snapshot()).toBe(before);

    expect((await runtime.handleMessage(env('/cog cycle on'))).text).toContain('enabled');
    for (const f of COGNITIVE_FLAGS) if (f.name !== 'flagCycleManager') expect(await cfg.isEnabled(f), f.name).toBe(flagsBefore[f.name]);
    const afterOn = await snapshot();
    await runtime.handleMessage(initiative);
    await runtime.flushCognitiveWrites();
    expect(await snapshot()).not.toBe(afterOn);
  });
});
