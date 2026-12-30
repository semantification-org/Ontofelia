import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, afterEach } from 'vitest';
import { FastifyInstance } from 'fastify';
import { startGateway } from '../../index.js';
import { getDefaultConfig } from '@ontofelia/config';

const MARKER = 'MARKER-SECRET-VALUE';

describe('POST /api/chat when the model does not answer', () => {
  let fastify: FastifyInstance | undefined;
  let stub: http.Server | undefined;

  afterEach(async () => {
    await fastify?.close();
    fastify = undefined;
    if (stub) await new Promise<void>((r) => { stub!.closeAllConnections(); stub!.close(() => r()); });
    stub = undefined;
  });

  const start = async (baseUrl: string, autoFallback = false) => {
    delete (globalThis as Record<symbol, unknown>)[Symbol.for('ontofelia-gateway-started')];
    const config = getDefaultConfig();
    config.gateway.token = 'test-secret';
    config.gateway.port = 0;
    config.memory.backend = 'memory';
    config.provider = { name: 'custom', baseUrl, defaultModel: 'stub/model', aliases: {}, autoFallback };
    fastify = await startGateway(config);
  };

  const chat = () => fastify!.inject({
    method: 'POST', url: '/api/chat',
    headers: { authorization: 'Bearer test-secret' },
    payload: { message: 'hello', agentId: 'default' },
  });

  const listen = async (handler: http.RequestListener): Promise<string> => {
    stub = http.createServer(handler);
    await new Promise<void>((r) => stub!.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(stub!.address() as AddressInfo).port}/v1`;
  };

  it('a dead model server gives 502 with error, code and session id', async () => {
    await start('http://127.0.0.1:9/v1');
    const res = await chat();
    expect(res.statusCode).toBe(502);
    const body = res.json();
    expect(body.code).toBe('MODEL_UNAVAILABLE');
    expect(body.error).toContain('the model server could not be reached');
    expect(typeof body.sessionId).toBe('string');
  });

  it('an error body of the model server never reaches the client', async () => {
    const url = await listen((_req, res) => { res.writeHead(401); res.end(`bad key ${MARKER}`); });
    await start(url);
    const res = await chat();
    expect(res.statusCode).toBe(502);
    expect(res.body).toContain('HTTP status 401');
    expect(res.body).not.toContain(MARKER);
  });

  it('autoFallback on with every model failing also gives 502', async () => {
    await start('http://127.0.0.1:9/v1', true);
    const res = await chat();
    expect(res.statusCode).toBe(502);
    expect(res.json().code).toBe('MODEL_UNAVAILABLE');
  });

  it('a model server that answers gives 200 with the text', async () => {
    const url = await listen((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'c1', choices: [{ message: { role: 'assistant', content: 'stub answer' }, finish_reason: 'stop' }] }));
    });
    await start(url);
    const res = await chat();
    expect(res.statusCode).toBe(200);
    expect(res.json().text).toBe('stub answer');
    expect(res.json().error).toBeUndefined();
  });
});
