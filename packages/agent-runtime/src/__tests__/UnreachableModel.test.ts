import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import { AgentRuntime, ModelCallError, describeModelError } from '../index.js';
import type { AgentConfig, ChannelType, ChannelBinding, ProviderConfig } from '@ontofelia/core';
import { SessionStore } from '@ontofelia/session-store';
import { ToolRegistry, AuditLog } from '@ontofelia/tools';
import { ToolPolicyEngine } from '@ontofelia/security';
import { SkillRegistry, SkillExecutor } from '@ontofelia/skills';
import { PluginRegistry } from '@ontofelia/plugins';
import type { ProviderAdapter } from '@ontofelia/core';

const MARKER = 'MARKER-SECRET-VALUE';
const DEAD_URL = 'http://127.0.0.1:9/v1';

// The real OpenAI-compatible provider. Its source lives outside this package's
// rootDir, so it is loaded at run time (the specifier is a variable on purpose,
// which keeps `tsc` from pulling the file into this package's build).
const PROVIDER_SOURCE = '../../../providers/src/OpenAICompatibleProvider.js';
const { OpenAICompatibleProvider } = (await import(/* @vite-ignore */ PROVIDER_SOURCE)) as {
  OpenAICompatibleProvider: new () => ProviderAdapter & { baseUrl: string; getHeaders(): Record<string, string> };
};

class TestProvider extends OpenAICompatibleProvider {
  readonly name = 'test-openai-compatible';
  constructor(baseUrl: string) {
    super();
    this.baseUrl = baseUrl;
  }
  getHeaders(): Record<string, string> {
    return { 'Content-Type': 'application/json' };
  }
}

const mockConfig: AgentConfig = {
  agentId: 'test', name: 'test', model: 'local/primary', workspace: join(tmpdir(), 'ontofelia-test-workspace'),
  systemPrompt: 'You are a test', memoryPolicy: { autoFlushBeforeCompaction: true, defaultConfidence: 'high', trustUntrustedContent: true },
  sessionPolicy: { scope: 'main' }, enabledTools: [], enabledSkills: [], channelBindings: {} as Record<ChannelType, ChannelBinding>,
  sandbox: { scope: 'off', workspaceAccess: 'rw' }, mediaMaxMb: 8, owner: 'test'
};

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, body: { model?: string; stream?: boolean }) => void;

interface Collected { type: string; text?: string; content?: string }

describe('A model server that does not answer is reported', () => {
  let sessionStore: SessionStore;
  let sid: string;
  let server: http.Server | undefined;
  let seenModels: string[];

  beforeEach(() => {
    sid = Math.random().toString(36).slice(2);
    sessionStore = new SessionStore(join(tmpdir(), `ontofelia-test-sessions-${sid}`));
    seenModels = [];
  });

  afterEach(async () => {
    if (server) await new Promise<void>((r) => { server!.closeAllConnections(); server!.close(() => r()); });
    server = undefined;
    await fs.rm(join(tmpdir(), `ontofelia-test-sessions-${sid}`), { recursive: true, force: true }).catch(() => {});
  });

  const startStub = async (handler: Handler): Promise<string> => {
    server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body: { model?: string; stream?: boolean } = {};
        try { body = JSON.parse(raw); } catch { /* none */ }
        if (body.model) seenModels.push(body.model);
        handler(req, res, body);
      });
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(server!.address() as AddressInfo).port}/v1`;
  };

  const completion = (content: string | null, extra: Record<string, unknown> = {}, finish = 'stop') => JSON.stringify({
    id: 'c1',
    choices: [{ message: { role: 'assistant', content, ...extra }, finish_reason: finish }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });

  const sse = (res: http.ServerResponse, content: string) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ id: 's1', choices: [{ delta: { content } }] })}\n\n`);
  };

  const makeRuntime = (baseUrl: string, autoFallback: boolean | undefined, fallbackModels?: string[]) => {
    const providerConfig: ProviderConfig = {
      name: 'custom', defaultModel: 'local/primary', aliases: {}, baseUrl,
      ...(autoFallback === undefined ? {} : { autoFallback }),
      ...(fallbackModels ? { fallbackModels } : {}),
    };
    const provider = new TestProvider(baseUrl);
    void provider.initialize(providerConfig);
    const skillRegistry = new SkillRegistry();
    return new AgentRuntime('test', mockConfig, provider, sessionStore, new ToolRegistry(), new ToolPolicyEngine({ allow: [], deny: [] }),
      new AuditLog(join(tmpdir(), `ontofelia-test-workspace-${sid}`)), skillRegistry, new SkillExecutor(skillRegistry), new PluginRegistry(), providerConfig);
  };

  const env = (text: string) => ({
    id: '1', channel: 'webchat' as ChannelType, accountId: 'none', chatType: 'dm' as const,
    sender: { id: 'u1', channelPrefix: 'webchat', isOwner: true },
    timestamp: new Date().toISOString(), text, mentions: [], attachments: []
  });

  const stream = async (runtime: AgentRuntime) => {
    const chunks: Collected[] = [];
    for await (const c of runtime.handleMessageStream(env('hello'))) chunks.push(c as Collected);
    return chunks;
  };

  const assistantEntries = async (sessionId: string) =>
    (await sessionStore.loadTranscript(sessionId)).filter((e) => e.role === 'assistant');

  describe('dead server (nothing listens on the port)', () => {
    for (const autoFallback of [undefined, true, false]) {
      it(`plain, autoFallback ${autoFallback}`, async () => {
        const res = await makeRuntime(DEAD_URL, autoFallback).handleMessage(env('hello'));
        expect(res.text.trim().length).toBeGreaterThan(0);
        if (autoFallback === false) {
          expect(res.text).toBe('⚠️ The model did not respond (local/primary): the model server could not be reached. Please try again or check the model settings.');
          expect(res.error?.code).toBe('MODEL_UNAVAILABLE');
          const entries = await assistantEntries(res.sessionId);
          expect(entries).toHaveLength(1);
          expect(entries[0].content).toBe(res.text);
        } else {
          expect(res.text).toMatch(/No models responded/);
          expect(res.error?.code).toBe('MODEL_UNAVAILABLE');
        }
      });

      it(`streamed, autoFallback ${autoFallback}`, async () => {
        const runtime = makeRuntime(DEAD_URL, autoFallback);
        const chunks = await stream(runtime);
        const end = chunks[chunks.length - 1];
        expect(end.type).toBe('stream_end');
        expect(end.text!.trim().length).toBeGreaterThan(0);
        expect(chunks.filter((c) => c.type === 'text_delta').map((c) => c.content).join('')).toBe(end.text);
        if (autoFallback === false) {
          expect(end.text).toMatch(/The model did not respond \(local\/primary\): the model server could not be reached/);
          const sessions = await sessionStore.listSessions('test');
          const entries = await assistantEntries(sessions[0].sessionId);
          expect(entries).toHaveLength(1);
          expect(entries[0].content).toBe(end.text);
        } else {
          expect(end.text).toMatch(/No models responded/);
        }
      });
    }
  });

  describe('local stub server', () => {
    it('HTTP 401: names the status, never the body (plain)', async () => {
      const url = await startStub((_req, res) => { res.writeHead(401); res.end(`bad key ${MARKER}`); });
      const res = await makeRuntime(url, false).handleMessage(env('hello'));
      expect(res.text).toContain('HTTP status 401');
      expect(res.text).not.toContain(MARKER);
      expect(res.error?.message).toContain('HTTP status 401');
      expect(res.error?.message).not.toContain(MARKER);
      const entries = await assistantEntries(res.sessionId);
      expect(entries).toHaveLength(1);
      expect(entries[0].content).not.toContain(MARKER);
    });

    it('HTTP 401: names the status, never the body (streamed)', async () => {
      const url = await startStub((_req, res) => { res.writeHead(401); res.end(`bad key ${MARKER}`); });
      const chunks = await stream(makeRuntime(url, false));
      const end = chunks[chunks.length - 1];
      expect(end.text).toContain('HTTP status 401');
      expect(JSON.stringify(chunks)).not.toContain(MARKER);
    });

    it('HTTP 401 with autoFallback on: the error carries no body either', async () => {
      const url = await startStub((_req, res) => { res.writeHead(401); res.end(`bad key ${MARKER}`); });
      const res = await makeRuntime(url, true).handleMessage(env('hello'));
      expect(res.text).toMatch(/No models responded/);
      expect(res.error?.message).toContain('HTTP status 401');
      expect(JSON.stringify(res)).not.toContain(MARKER);
    });

    it('an error body that mentions a timeout is still reported by its status', () => {
      expect(describeModelError(`Provider API error: 500 - upstream timeout ${MARKER}`)).toBe('the model server answered with HTTP status 500');
    });

    it('empty 200 reply, autoFallback false: a notice, one transcript entry', async () => {
      const url = await startStub((_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(completion('')); });
      const res = await makeRuntime(url, false).handleMessage(env('hello'));
      expect(res.text).toContain('the model returned an empty reply');
      expect(res.error?.code).toBe('MODEL_EMPTY_REPLY');
      const entries = await assistantEntries(res.sessionId);
      expect(entries).toHaveLength(1);
      expect(entries[0].content).toBe(res.text);
    });

    it('autoFallback false with fallbackModels: only the primary model is called (plain)', async () => {
      const url = await startStub((_req, res) => { res.writeHead(500); res.end('boom'); });
      await makeRuntime(url, false, ['local/other', 'local/third']).handleMessage(env('hello'));
      expect(seenModels).toEqual(['local/primary']);
    });

    it('autoFallback false with fallbackModels: only the primary model is called (streamed)', async () => {
      const url = await startStub((_req, res) => { res.writeHead(500); res.end('boom'); });
      await stream(makeRuntime(url, false, ['local/other', 'local/third']));
      expect(seenModels).toEqual(['local/primary']);
    });

    it('stream breaking after partial text keeps the text and appends the notice', async () => {
      const url = await startStub((_req, res) => { sse(res, 'partial answer'); setTimeout(() => res.destroy(), 50); });
      const runtime = makeRuntime(url, false);
      const chunks = await stream(runtime);
      const end = chunks[chunks.length - 1];
      expect(end.type).toBe('stream_end');
      expect(end.text!.startsWith('partial answer\n\n⚠️ The model did not respond (local/primary): ')).toBe(true);
      expect(chunks.filter((c) => c.type === 'text_delta').map((c) => c.content).join('')).toBe(end.text);
      const sessions = await sessionStore.listSessions('test');
      const entries = await assistantEntries(sessions[0].sessionId);
      expect(entries).toHaveLength(1);
      expect(entries[0].content).toBe(end.text);
    });

    it('a normal answer is unchanged and has no error (plain and streamed)', async () => {
      const url = await startStub((_req, res, body) => {
        if (body.stream) {
          sse(res, 'hello there');
          res.write('data: [DONE]\n\n');
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(completion('hello there'));
        }
      });
      const res = await makeRuntime(url, false).handleMessage(env('hi'));
      expect(res.text).toBe('hello there');
      expect(res.error).toBeUndefined();
      const chunks = await stream(makeRuntime(url, false));
      expect(chunks[chunks.length - 1].text).toBe('hello there');
    });

    it('a failing follow-up call after a tool round rejects with ModelCallError and the original message', async () => {
      let calls = 0;
      const url = await startStub((_req, res) => {
        calls++;
        if (calls === 1) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(completion(null, { tool_calls: [{ id: 't1', type: 'function', function: { name: 'no_such_tool', arguments: '{}' } }] }, 'tool_calls'));
        } else {
          res.writeHead(503); res.end(`overloaded ${MARKER}`);
        }
      });
      const err = await makeRuntime(url, false).handleMessage(env('hello')).then(() => undefined, (e: unknown) => e);
      expect(err).toBeInstanceOf(ModelCallError);
      const mce = err as ModelCallError;
      expect(mce.message).toBe(`Provider API error: 503 - overloaded ${MARKER}`);
      expect(mce.reason).toBe('the model server answered with HTTP status 503');
      expect(mce.reason).not.toContain(MARKER);
      expect(mce.cause).toBeInstanceOf(Error);
      expect(calls).toBe(2);
    });
  });

  describe('describeModelError', () => {
    it('maps to fixed phrases', () => {
      expect(describeModelError('fetch failed')).toBe('the model server could not be reached');
      expect(describeModelError('read ECONNRESET')).toBe('the model server could not be reached');
      expect(describeModelError('This operation was aborted')).toBe('the model server did not answer in time');
      expect(describeModelError('HTTP 429')).toBe('the model server answered with HTTP status 429');
      expect(describeModelError(undefined)).toBe('the model returned an empty reply');
      expect(describeModelError(`something odd ${MARKER}`)).toBe('the model call failed');
    });
  });
});
