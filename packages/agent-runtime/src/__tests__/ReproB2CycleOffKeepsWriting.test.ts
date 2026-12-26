import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { AgentRuntime } from '../index.js';
import { CognitiveConfig, COGNITIVE_FLAGS } from '../cognitive/CognitiveConfig.js';
import { GoalStack } from '../cognitive/GoalStack.js';
import type {
  AgentConfig, ProviderAdapter, ChatRequest, ChatResponse, StreamEvent,
  ChannelType, ChannelBinding, MessageEnvelope, TriplestoreAdapter,
} from '@ontofelia/core';
import { SessionStore } from '@ontofelia/session-store';
import { ToolRegistry, AuditLog } from '@ontofelia/tools';
import { ToolPolicyEngine } from '@ontofelia/security';
import { SkillRegistry, SkillExecutor } from '@ontofelia/skills';
import { PluginRegistry } from '@ontofelia/plugins';
import { OxigraphAdapter, KnowledgeEngine, GraphRegistry, EpisodicMemory } from '@ontofelia/semantic-memory';
import * as os from 'os';
import * as path from 'path';
import { promises as fs } from 'fs';

// Regression guard: `/cog cycle off` is the switch for the whole cognitive layer
// (the help text says so). With the cycle off, an initiative cycle, a button-choice
// episode and an episodic consolidation run must write nothing. Each action has a
// positive control (cycle on, the action writes) so a zero delta cannot come from
// a broken setup.

const AGENT = 'ontofelia';
const COGT = 'urn:shared:ontology#cog/';
const CORE = 'urn:shared:ontology#';
const CLAIMS = `urn:${AGENT}:claims`;
const WORLDVIEW = `urn:${AGENT}:worldview`;
const DAY = 86_400_000;
const T0 = Date.parse('2026-09-01T10:00:00.000Z');
const SESSION = 'b2-session';

const mockConfig: AgentConfig = {
  agentId: AGENT, name: 'test', model: 'mock/mock', workspace: join(tmpdir(), 'ontofelia-reprob2-ws'),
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
const BUTTONS = [{ text: 'A', callbackData: '/model a' }, { text: 'B', callbackData: '/model b' }];
const anna = { id: 'anna', channelPrefix: 'telegram', isOwner: false };

describe('/cog cycle off and the rest of the layer', () => {
  let store: TriplestoreAdapter;
  let runtime: AgentRuntime;
  let cfg: CognitiveConfig;
  let dataDir: string;
  let sessDir: string;
  let wsDir: string;
  let goalUri: string;
  let n = 0;

  beforeEach(async () => {
    const sid = Math.random().toString(36).slice(2);
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), `reprob2-store-${sid}-`));
    store = new OxigraphAdapter();
    await store.initialize({ backend: 'oxigraph', type: 'embedded', dataDir, port: 0, endpoint: '' });
    const registry = GraphRegistry.create([AGENT]);
    const ke = new KnowledgeEngine(store, undefined, registry);
    sessDir = await fs.mkdtemp(path.join(os.tmpdir(), `reprob2-sess-${sid}-`));
    wsDir = path.join(os.tmpdir(), `reprob2-ws-${sid}`);
    const sessionStore = new SessionStore(sessDir);
    runtime = new AgentRuntime(
      AGENT, mockConfig, new StubProvider(), sessionStore,
      new ToolRegistry(), new ToolPolicyEngine({ allow: [], deny: [] }),
      new AuditLog(wsDir), new SkillRegistry(),
      new SkillExecutor(new SkillRegistry()), new PluginRegistry(), undefined, ke, undefined,
    );
    cfg = new CognitiveConfig(store, AGENT);

    // The layer on: the cycle plus the flags the three actions are gated by.
    for (const f of ['flagGoalStack', 'flagEpisodicMemory', 'flagInitiative', 'flagEpisodicConsolidation']) {
      await cfg.setEnabled(flag(f), true);
    }
    await runtime.handleMessage(env('/cog cycle on'));
    expect(await cfg.isCycleManagerEnabled()).toBe(true);

    // Fixtures: an initiative goal, and three sessions of one user asserting the same triple.
    goalUri = await new GoalStack(store, registry, AGENT, SESSION).push({
      goalType: `${COGT}OwnerRequestedWork`, goalLabel: 'Initiative goal', priority: 0.6, forUser: 'owner',
    });
    const em = new EpisodicMemory(store, AGENT);
    for (let i = 0; i < 3; i++) {
      const claim = `urn:claim:b2_${++n}`;
      await store.update(`INSERT DATA { GRAPH <${CLAIMS}> {
        <${claim}> a <${CORE}Claim> ; <${CORE}claimSubject> <urn:entity:Anna> ; <${CORE}claimPredicate> <urn:core#likes> ;
          <${CORE}claimObject> <urn:entity:Tea> ; <${CORE}status> "accepted" ; <${CORE}assertedInGraph> <${WORLDVIEW}> ;
          <${CORE}sourceKind> "user" . } }`);
      await em.append({
        episodeType: 'message-received', forUser: 'anna', sessionId: `b2s${i}`,
        occurredAt: new Date(T0 + i * DAY), hasClaim: [claim], factGraph: `urn:${AGENT}:user:anna`,
      });
    }
    await runtime.flushCognitiveWrites();
  });

  afterEach(async () => {
    await runtime.flushCognitiveWrites();
    for (const d of [dataDir, sessDir, wsDir]) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
  });

  const quads = async (graphPrefix?: string): Promise<number> => {
    const filter = graphPrefix ? `FILTER(STRSTARTS(STR(?g), "${graphPrefix}"))` : '';
    const r = await store.query(`SELECT ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } ${filter} }`);
    return (r.bindings ?? []).length;
  };

  const initiativeRun = async () => {
    await runtime.handleMessage({
      id: 'i1', channel: 'system' as ChannelType, accountId: 'initiative', chatType: 'initiative',
      sender: { id: 'initiative', channelPrefix: 'system', isOwner: true },
      timestamp: new Date().toISOString(), text: 'Initiative wake', mentions: [], attachments: [],
      routingHints: { sessionId: SESSION, initiativeGoalId: goalUri },
    } as MessageEnvelope);
    await runtime.flushCognitiveWrites();
  };
  const buttonChoice = async () => {
    await runtime.recordChoiceOffered({ sender: anna, channel: 'telegram', sessionId: 'b2-choice', offerRef: 'telegram:chat:1', buttons: BUTTONS });
    await runtime.flushCognitiveWrites();
  };
  const consolidation = async () => {
    await runtime.runEpisodicConsolidation();
    await runtime.flushCognitiveWrites();
  };

  const actions: Array<{ name: string; run: () => Promise<void>; measure: () => Promise<number>; what: string }> = [
    { name: 'an initiative cycle', run: initiativeRun, measure: () => quads(`urn:${AGENT}:cog:`), what: 'cognitive graph triples' },
    { name: 'a button-choice episode', run: buttonChoice, measure: () => quads(`urn:${AGENT}:cog:`), what: 'cognitive graph triples' },
    { name: 'an episodic consolidation run', run: consolidation, measure: () => quads(), what: 'triples in all graphs' },
  ];

  for (const a of actions) {
    it(`control, cycle on: ${a.name} writes (${a.what} grow)`, async () => {
      const before = await a.measure();
      await a.run();
      expect(await a.measure()).toBeGreaterThan(before);
    });

    it(`after /cog cycle off: ${a.name} writes nothing (${a.what} unchanged)`, async () => {
      const off = await runtime.handleMessage(env('/cog cycle off'));
      expect(off.text).toContain('disabled');
      expect(await cfg.isCycleManagerEnabled()).toBe(false);
      await runtime.flushCognitiveWrites();
      const before = await a.measure();
      await a.run();
      expect(await a.measure(), `${a.what} after ${a.name}`).toBe(before);
    });
  }
});
