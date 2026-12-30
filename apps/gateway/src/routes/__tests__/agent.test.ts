import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { FastifyInstance } from 'fastify';
import { startGateway } from '../../index.js';
import { getDefaultConfig, OntofeliaConfig } from '@ontofelia/config';

describe('Agent Routes', () => {
  let fastify: FastifyInstance;
  let config: OntofeliaConfig;
  let stub: http.Server;

  beforeAll(async () => {
    // A local stand-in for the model server, so the tests make no outside call.
    stub = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'c1', choices: [{ message: { role: 'assistant', content: 'stub answer' }, finish_reason: 'stop' }] }));
    });
    await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
    const stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}/v1`;
    delete (globalThis as Record<symbol, unknown>)[Symbol.for('ontofelia-gateway-started')];
    config = getDefaultConfig();
    config.gateway.token = 'test-secret';
    config.gateway.port = 0;
    config.memory.backend = 'memory';
    config.provider = { name: 'custom', baseUrl: stubUrl, defaultModel: 'stub/model', aliases: {}, autoFallback: false };
    fastify = await startGateway(config);
  });

  afterAll(async () => {
    await fastify.close();
    await new Promise<void>((r) => { stub.closeAllConnections(); stub.close(() => r()); });
  });

  beforeEach(() => {
    delete (globalThis as Record<symbol, unknown>)[Symbol.for('ontofelia-gateway-started')];
  });

  it('lists available tools', async () => {
    const res = await fastify.inject({ method: 'GET', url: '/api/tools', headers: { authorization: 'Bearer test-secret' } });
    expect(res.statusCode).toBe(200);
    const tools = res.json();
    expect(Array.isArray(tools)).toBe(true);
    expect(tools.length).toBeGreaterThan(0);
    expect(tools[0]).toHaveProperty('name');
  });

  it('allows fetching agent list', async () => {
    const res = await fastify.inject({ method: 'GET', url: '/api/agents', headers: { authorization: 'Bearer test-secret' } });
    expect(res.statusCode).toBe(200);
    expect(Array.isArray(res.json())).toBe(true);
  });

  it('allows fetching single agent state', async () => {
    const res = await fastify.inject({ method: 'GET', url: '/api/agents/default', headers: { authorization: 'Bearer test-secret' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveProperty('agentId', 'ontofelia');
  });

  it('rejects chat with invalid agentId', async () => {
    const res = await fastify.inject({ 
      method: 'POST', url: '/api/chat', 
      headers: { authorization: 'Bearer test-secret' },
      payload: { message: 'hello', agentId: 'non-existent' }
    });
    expect(res.statusCode).toBe(404);
  });

  it('allows chat with valid agent', async () => {
    const res = await fastify.inject({ 
      method: 'POST', url: '/api/chat', 
      headers: { authorization: 'Bearer test-secret' },
      payload: { message: 'hello', agentId: 'default' }
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toBeDefined();
  });

  it('allows listing sessions', async () => {
    const res = await fastify.inject({ method: 'GET', url: '/api/sessions', headers: { authorization: 'Bearer test-secret' } });
    expect(res.statusCode).toBe(200);
    expect(Array.isArray(res.json())).toBe(true);
  });
});
