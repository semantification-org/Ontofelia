import { describe, it, expect, vi } from 'vitest';
import { closeGatewayResources, type GatewayResources } from '../closeResources.js';

/** A fake agent whose stop() lands its queued write one tick later, like a held persist. */
function agentWithQueuedWrite(landed: string[], name = 'write') {
  return {
    stop: vi.fn(async () => {
      await new Promise<void>(resolve => setImmediate(resolve));
      landed.push(name);
    }),
  };
}

function resources(over: Partial<GatewayResources> = {}): { r: GatewayResources; events: string[] } {
  const events: string[] = [];
  const r: GatewayResources = {
    channelRegistry: { disconnectAll: vi.fn(async () => { events.push('channels'); }) },
    scheduler: { stop: vi.fn(() => { events.push('scheduler'); }) },
    agents: [],
    sessionStore: { close: vi.fn(() => { events.push('sessions'); }) },
    triplestore: { stop: vi.fn(async () => { events.push('triplestore'); }) },
    ...over,
  };
  return { r, events };
}

describe('closeGatewayResources', () => {
  it('lands the queued cognitive writes before the triplestore stops', async () => {
    const landed: string[] = [];
    const seenAtTriplestoreStop: string[][] = [];
    const { r, events } = resources({
      agents: [agentWithQueuedWrite(landed, 'a'), agentWithQueuedWrite(landed, 'b')],
      triplestore: { stop: vi.fn(async () => { seenAtTriplestoreStop.push([...landed]); events.push('triplestore'); }) },
    });
    await closeGatewayResources(r);
    expect(seenAtTriplestoreStop).toEqual([['a', 'b']]);
    expect(events).toEqual(['channels', 'scheduler', 'sessions', 'triplestore']);
  });

  it('stops the sources of new turns before the agents', async () => {
    const order: string[] = [];
    const { r } = resources({
      channelRegistry: { disconnectAll: async () => { order.push('channels'); } },
      scheduler: { stop: () => { order.push('scheduler'); } },
      agents: [{ stop: async () => { order.push('agent'); } }],
    });
    await closeGatewayResources(r);
    expect(order).toEqual(['channels', 'scheduler', 'agent']);
  });

  it('stops the triplestore and Fuseki when one agent flush throws, and still flushes the others', async () => {
    const landed: string[] = [];
    const fuseki = { stop: vi.fn(async () => {}) };
    const watchdog = { stop: vi.fn() };
    const { r } = resources({
      agents: [{ stop: async () => { throw new Error('flush failed'); } }, agentWithQueuedWrite(landed)],
      fusekiManager: fuseki,
      fusekiWatchdog: watchdog,
    });
    await expect(closeGatewayResources(r)).resolves.toBeUndefined();
    expect(landed).toEqual(['write']);
    expect(r.triplestore.stop).toHaveBeenCalledTimes(1);
    expect(watchdog.stop).toHaveBeenCalledTimes(1);
    expect(fuseki.stop).toHaveBeenCalledTimes(1);
  });

  it('stops the triplestore after the bound when an agent flush hangs', async () => {
    vi.useFakeTimers();
    try {
      const { r } = resources({ agents: [{ stop: () => new Promise<void>(() => {}) }] });
      const done = closeGatewayResources(r, { agentFlushTimeoutMs: 500 });
      await vi.advanceTimersByTimeAsync(499);
      expect(r.triplestore.stop).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await done;
      expect(r.triplestore.stop).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
