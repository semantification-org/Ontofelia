import { createLogger } from '@ontofelia/core';

const logger = createLogger('gateway');

/** The pieces of the gateway that closing has to wind down, in the order they are used. */
export interface GatewayResources {
  channelRegistry: { disconnectAll(): Promise<unknown> };
  scheduler: { stop(): void };
  /** Every agent; `stop()` flushes its queued cognitive writes. */
  agents: Iterable<{ stop(): Promise<void> }>;
  sessionStore: { close(): void };
  triplestore: { stop(): Promise<unknown> };
  fusekiWatchdog?: { stop(): void } | null;
  fusekiManager?: { stop(): Promise<unknown> } | null;
}

/** Upper bound for flushing all agents, so a hung flush cannot keep the triplestore running. */
export const AGENT_FLUSH_TIMEOUT_MS = 5_000;

/**
 * Winds the gateway down. Order: first what can start new cognitive writes (the
 * channels, which feed turns to the agents, then the scheduler and its initiative
 * wakes), then the agents (their queued writes land), and only then the session
 * store, the triplestore and Fuseki. A failing or hanging step is logged and
 * never keeps the later ones from running.
 */
export async function closeGatewayResources(
  r: GatewayResources,
  opts: { agentFlushTimeoutMs?: number } = {},
): Promise<void> {
  const attempt = async (what: string, step: () => unknown): Promise<void> => {
    try {
      await step();
    } catch (e) {
      logger.warn(`Could not ${what} cleanly: ${(e as Error).message}`);
    }
  };

  await attempt('disconnect the channels', () => r.channelRegistry.disconnectAll());
  await attempt('stop the scheduler', () => r.scheduler.stop());

  const timeoutMs = opts.agentFlushTimeoutMs ?? AGENT_FLUSH_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<'timeout'>(resolve => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  const flushed = Promise.all(
    [...r.agents].map(a => attempt('flush an agent', () => a.stop())),
  ).then(() => 'flushed' as const);
  if ((await Promise.race([flushed, timedOut])) === 'timeout') {
    logger.warn(`Agents did not flush within ${timeoutMs} ms; stopping the triplestore anyway`);
  }
  if (timer) clearTimeout(timer);

  await attempt('close the session store', () => r.sessionStore.close());
  await attempt('stop the triplestore', () => r.triplestore.stop());
  if (r.fusekiWatchdog) await attempt('stop the Fuseki watchdog', () => r.fusekiWatchdog!.stop());
  if (r.fusekiManager) await attempt('stop Fuseki', () => r.fusekiManager!.stop());
}
