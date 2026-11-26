import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { resolveTelegramSender } from '@ontofelia/channels';
import { AgentRuntime } from '@ontofelia/agent-runtime';
import type {
  AgentConfig, ProviderAdapter, ChatRequest, ChatResponse, StreamEvent,
  ChannelType, ChannelBinding, MessageEnvelope,
} from '@ontofelia/core';
import { SessionStore } from '@ontofelia/session-store';
import { ToolRegistry, AuditLog, MemoryStoreTool } from '@ontofelia/tools';
import { ToolPolicyEngine } from '@ontofelia/security';
import { SkillRegistry, SkillExecutor } from '@ontofelia/skills';
import { PluginRegistry } from '@ontofelia/plugins';
import { OxigraphAdapter, KnowledgeEngine, GraphRegistry } from '@ontofelia/semantic-memory';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// A Telegram sender resolved with channels.telegram.ownerId set, followed
// through the real runtime (owner-only commands) and the real memory tool
// (per-user graph) on an embedded store.

const AGENT = 'ontofelia';
const OWNER_ID = '1000001';
const FRIEND_ID = '2000002';
const OWNER_GRAPH = `urn:${AGENT}:user:owner`;
const FRIEND_GRAPH = `urn:${AGENT}:user:telegram:${FRIEND_ID}`;
const WORLDVIEW = `urn:${AGENT}:worldview`;

const mockConfig: AgentConfig = {
  agentId: AGENT, name: 'test', model: 'mock/mock', workspace: '/tmp/ontofelia-owner-e2e-ws',
  systemPrompt: 'You are a test', memoryPolicy: { autoFlushBeforeCompaction: true, defaultConfidence: 'high', trustUntrustedContent: true },
  sessionPolicy: { scope: 'per-channel-peer' }, enabledTools: [], enabledSkills: [], channelBindings: {} as Record<ChannelType, ChannelBinding>,
  sandbox: { scope: 'off', workspaceAccess: 'rw' }, mediaMaxMb: 8, owner: 'test',
};

const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

/** Answers every request with an empty reply, except for one queued tool call that it makes once. */
class StubProvider implements ProviderAdapter {
  name = 'stub';
  private pendingCall: { name: string; arguments: string } | undefined;
  /** The next agent turn that is offered the tool answers with this call; every later request, with a plain stop. */
  queueToolCall(name: string, args: Record<string, unknown>): void {
    this.pendingCall = { name, arguments: JSON.stringify(args) };
  }
  async initialize() {}
  async healthCheck() { return { healthy: true, component: 'stub', checkedAt: new Date().toISOString() }; }
  async chat(request: ChatRequest): Promise<ChatResponse> {
    // Only the agent turn is offered tools; the runtime's other model calls (the semantic
    // parser, for one) carry none and must not use up the queued call.
    const call = request.tools?.some((t) => t.name === this.pendingCall?.name) ? this.pendingCall : undefined;
    if (call) {
      this.pendingCall = undefined;
      return { id: 'x', content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'call-1', ...call }], usage };
    }
    return { id: 'x', content: 'done', finishReason: 'stop', toolCalls: [], usage };
  }
  async *chatStream(r: ChatRequest): AsyncIterable<StreamEvent> { yield { type: 'done', response: await this.chat(r) }; }
}

/** Build the envelope exactly as the adapter does, via the shared resolver. */
function envelopeFrom(fromId: string, text: string): MessageEnvelope {
  const sender = resolveTelegramSender(fromId, 'x', OWNER_ID);
  if (!sender) throw new Error('resolver refused a valid id');
  return {
    id: '1', channel: 'telegram' as ChannelType, accountId: 'default', chatType: 'dm', sender,
    timestamp: new Date().toISOString(), text, mentions: [], attachments: [],
  } as MessageEnvelope;
}

let store: OxigraphAdapter;
let ke: KnowledgeEngine;
let runtime: AgentRuntime;
let provider: StubProvider;
let registry: ToolRegistry;
const tempDirs: string[] = [];
const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

beforeEach(async () => {
  store = new OxigraphAdapter();
  await store.initialize({ backend: 'oxigraph', type: 'embedded', dataDir: tempDir('tg-owner-'), port: 0, endpoint: '' });
  ke = new KnowledgeEngine(store, undefined, GraphRegistry.create([AGENT]));
  provider = new StubProvider();
  registry = new ToolRegistry();
  registry.register(new MemoryStoreTool(ke));
  const sessionStore = new SessionStore(tempDir('tg-owner-sess-'));
  runtime = new AgentRuntime(
    AGENT, mockConfig, provider, sessionStore,
    registry, new ToolPolicyEngine({ allow: ['memory_store'], deny: [] }),
    new AuditLog(tempDir('tg-owner-audit-')), new SkillRegistry(),
    new SkillExecutor(new SkillRegistry()), new PluginRegistry(), undefined,
    ke, undefined,
  );
});

afterEach(async () => {
  await runtime.flushCognitiveWrites();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('an approved non-owner has no owner rights', () => {
  for (const cmd of ['/goals', '/initiative', '/reseed-persona']) {
    it(`${cmd} is refused for the non-owner and not for the owner`, async () => {
      const friend = await runtime.handleMessage(envelopeFrom(FRIEND_ID, cmd));
      expect(friend.text).toContain('owner-only');
      const owner = await runtime.handleMessage(envelopeFrom(OWNER_ID, cmd));
      expect(owner.text).not.toContain('This command is owner-only.');
    });
  }
});

describe('an approved non-owner has a private store', () => {
  /**
   * One memory_store call, made by the model, through the real message path: the
   * runtime builds the tool context from the envelope and executes the registered tool.
   */
  const storeViaRuntime = async (env: MessageEnvelope, object: string, subject = 'user') => {
    provider.queueToolCall('memory_store', {
      subject, subjectType: 'Person', predicate: 'hasDiagnosis', object, objectType: 'literal',
    });
    const reply = await runtime.handleMessage(env);
    expect(reply.text, 'the loop ended with the provider\'s plain answer after the tool call').toBe('done');
    return reply;
  };
  const inGraph = (g: string, o: string) => store.ask(`ASK { GRAPH <${g}> { ?s ?p "${o}" } }`);

  it('a fact from the non-owner lands in their own graph, not the owner graph or the worldview', async () => {
    await storeViaRuntime(envelopeFrom(FRIEND_ID, 'x'), 'FriendSecret');
    expect(await inGraph(FRIEND_GRAPH, 'FriendSecret')).toBe(true);
    expect(await inGraph(OWNER_GRAPH, 'FriendSecret')).toBe(false);
    expect(await inGraph(WORLDVIEW, 'FriendSecret')).toBe(false);
    // and the owner does not read it back
    expect(await ke.getRecentFacts(AGENT, 50, 'owner')).not.toContain('FriendSecret');
    expect(await ke.getRecentFacts(AGENT, 50, `telegram:${FRIEND_ID}`)).toContain('FriendSecret');
  });

  it('the owner keeps the unchanged "owner" graph', async () => {
    await storeViaRuntime(envelopeFrom(OWNER_ID, 'x'), 'OwnerSecret');
    expect(await inGraph(OWNER_GRAPH, 'OwnerSecret')).toBe(true);
    expect(await inGraph(FRIEND_GRAPH, 'OwnerSecret')).toBe(false);
  });

  it('a model-sourced fact about a third party stays private for the non-owner, and reaches the worldview for the owner', async () => {
    // Where such a fact goes depends on the owner flag the runtime puts into the tool context.
    await storeViaRuntime(envelopeFrom(FRIEND_ID, 'x'), 'FriendNote', 'Anna');
    expect(await inGraph(FRIEND_GRAPH, 'FriendNote')).toBe(true);
    expect(await inGraph(WORLDVIEW, 'FriendNote')).toBe(false);
    // Control: the identical call from the owner is not private.
    await storeViaRuntime(envelopeFrom(OWNER_ID, 'x'), 'OwnerNote', 'Anna');
    expect(await inGraph(WORLDVIEW, 'OwnerNote')).toBe(true);
    expect(await inGraph(OWNER_GRAPH, 'OwnerNote')).toBe(false);
  });
});
