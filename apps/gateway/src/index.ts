import Fastify, { FastifyInstance } from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import fastifyMultipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { OntofeliaConfig } from '@ontofelia/config';
import { createLogger, AgentConfig, ChannelType, ChannelBinding, MessageEnvelope, PRIMARY_AGENT_ID, resolveAgentId } from '@ontofelia/core';
import { SessionStore } from '@ontofelia/session-store';
import { AgentRuntime, InitiativeService, NotificationService, INITIATIVE_JOB_PREFIX } from '@ontofelia/agent-runtime';
import type { InitiativeSessionPort, NotificationChannelPort } from '@ontofelia/agent-runtime';
import { NotifyOwnerTool, ListGoalsTool, ArmGoalTool, UpdateGoalStepTool } from '@ontofelia/tools';
import type { SessionOrigin } from '@ontofelia/core';
import { resolveOwnerTarget } from './services/notificationTarget.js';
import { MockProvider } from '@ontofelia/testkit';
import { ProviderFactory } from '@ontofelia/providers';
import { safeCompareSecret } from '@ontofelia/security';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { fileURLToPath } from 'url';

import { initTriplestore } from './services/triplestore.js';
import { REASONING_CATCHUP_JOB, REASONING_CATCHUP_DEFAULT, runReasoningCatchupJob } from './services/reasoningCatchup.js';
import { initToolRegistry } from './services/tools.js';
import { initChannels } from './services/channels.js';
import { closeGatewayResources } from './closeResources.js';
import { initPluginsAndSkills } from './services/plugins.js';
import type { GatewayContext } from './context.js';
import { DEFAULT_SYSTEM_PROMPT } from './defaultSystemPrompt.js';

const GATEWAY_GUARD = Symbol.for('ontofelia-gateway-started');

/**
 * Normalises a raw request URL for prefix decisions: strips the query, decodes percent-encoding
 * the way the router does, collapses repeated slashes and lowercases. Returns null when the
 * path cannot be decoded, so callers can fail closed.
 */
function normalizeRequestPath(rawUrl: string): string | null {
  const queryAt = rawUrl.search(/[?#]/);
  const rawPath = queryAt === -1 ? rawUrl : rawUrl.slice(0, queryAt);
  try {
    return decodeURIComponent(rawPath).replace(/\/{2,}/g, '/').toLowerCase();
  } catch {
    return null;
  }
}

function isPathUnder(rawUrl: string, prefix: string): boolean {
  const p = normalizeRequestPath(rawUrl);
  if (p === null) return true;
  return p === prefix || p.startsWith(prefix + '/');
}

/** True when the decoded path is the API prefix or below it; undecodable paths count as API. */
function isApiPath(rawUrl: string): boolean {
  return isPathUnder(rawUrl, '/api');
}

/** Serves the built web UI from `webUiDist` and falls back to index.html for non-API, non-WS paths. */
export async function registerWebUi(fastify: FastifyInstance, webUiDist: string): Promise<void> {
  await fastify.register(fastifyStatic, { root: webUiDist, prefix: '/' });
  fastify.setNotFoundHandler(async (request, reply) => {
    if (!isApiPath(request.url) && !isPathUnder(request.url, '/ws') && !isPathUnder(request.url, '/webhooks')) {
      return reply.sendFile('index.html');
    }
    reply.code(404).send({ error: 'Not found' });
  });
}

export async function startGateway(config: OntofeliaConfig): Promise<FastifyInstance> {
  // Guard against dual-package hazard (tsx may resolve this module twice)
  if ((globalThis as Record<symbol, boolean>)[GATEWAY_GUARD]) {
    return null as unknown as FastifyInstance;
  }
  (globalThis as Record<symbol, boolean>)[GATEWAY_GUARD] = true;

  const logger = createLogger('gateway');

  if (!config.gateway.token || config.gateway.token.trim() === '') {
    throw new Error('Gateway token is required. Run ontofelia onboard to generate one.');
  }

  // --- Provider ---
  let provider: import('@ontofelia/core').ProviderAdapter;
  if (config.provider && config.provider.name !== 'mock') {
    const providerInstance = ProviderFactory.create(config.provider.name);
    if ((config.provider.name === 'openai' || config.provider.name === 'openai-codex') && !config.provider.apiKey) {
      const storedToken = await (providerInstance as unknown as { loadStoredToken: () => Promise<string | null> }).loadStoredToken();
      if (storedToken) {
        (config.provider as import('@ontofelia/core').ProviderConfig).oauthToken = storedToken;
        logger.info(`Using stored OAuth token for ${config.provider.name}`);
      }
    }
    await providerInstance.initialize(config.provider as import('@ontofelia/core').ProviderConfig);
    provider = providerInstance;
    logger.info(`Provider: ${config.provider.name} (${config.provider.defaultModel})`);
  } else {
    provider = new MockProvider();
    logger.warn('No provider configured — using MockProvider');
  }

  // --- Media & Nodes ---
  const { MediaStore, SignedUrlService, MimeDetector } = await import('@ontofelia/media');
  const { NodeRegistry } = await import('@ontofelia/nodes');
  const mediaDir = path.join(os.homedir(), '.ontofelia', 'media');
  const mediaStore = new MediaStore(mediaDir, path.join(mediaDir, 'db.json'));
  await mediaStore.initialize();
  const signedUrlService = new SignedUrlService(config.gateway.token || 'secret');
  const mimeDetector = new MimeDetector();
  const nodeRegistry = new NodeRegistry(path.join(os.homedir(), '.ontofelia', 'nodes.json'));
  await nodeRegistry.load();

  // --- Sessions ---
  const agentsPath = path.join(config.agents.defaults.workspace.replace(/^~/, os.homedir()), '..', 'agents', PRIMARY_AGENT_ID, 'sessions');
  const sessionStore = new SessionStore(agentsPath);

  // --- Triplestore & Knowledge ---
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const { triplestore, fusekiManager, fusekiWatchdog, knowledgeEngine, ontologyManager, conflictDetector, reflectionRunner, ontologyBasePath } =
    await initTriplestore(config, currentDir, logger);

  // --- Sandbox ---
  const { DockerSandboxAdapter, NoopSandboxAdapter } = await import('@ontofelia/sandbox');
  const defaultSandboxConfig: AgentConfig['sandbox'] = {
    scope: config.agents.defaults.sandbox.scope,
    workspaceAccess: config.agents.defaults.sandbox.workspaceAccess
  };
  const sandboxAdapter = defaultSandboxConfig.scope !== 'off'
    ? new DockerSandboxAdapter()
    : new NoopSandboxAdapter();

  // --- Tools & Policy ---
  const { toolRegistry, toolPolicy, auditLog } =
    await initToolRegistry(config, knowledgeEngine, triplestore, sandboxAdapter, ontologyManager, defaultSandboxConfig, logger);

  // Auto-populate urn:<agent>:skills from the live tool registry. Per concept
  // §2 this graph is auto-generated documentation of what the agent can do —
  // not a place anyone writes to manually. Rebuilt on every boot so removed
  // tools do not linger.
  try {
    const tools = toolRegistry.list().map(t => ({
      name: t.name,
      description: t.description,
      category: (t as { category?: string }).category,
    }));
    const written = await knowledgeEngine.seedSkillsGraph(PRIMARY_AGENT_ID, tools);
    logger.info(`Skills graph seeded with ${written} tool descriptors`);
  } catch (e) {
    logger.warn('Could not seed skills graph: ' + (e as Error).message);
  }

  // Auto-populate urn:<agent>:setup with the runtime environment so the
  // setup graph reflects the live configuration (concept §2).
  try {
    await knowledgeEngine.seedSetupGraph(PRIMARY_AGENT_ID, {
      triplestoreBackend: config.memory.backend,
      reasonerBackend: 'reasonable',
      reasonerProfile: config.memory.reasoner?.profile,
      sandboxScope: config.agents.defaults.sandbox.scope,
      workspace: config.agents.defaults.workspace,
      gatewayHost: config.gateway.host,
      gatewayPort: config.gateway.port,
    });
    logger.info('Setup graph seeded');
  } catch (e) {
    logger.warn('Could not seed setup graph: ' + (e as Error).message);
  }

  // Block NoopSandbox in production if dangerous tools are allowed
  const isProduction = process.env.NODE_ENV === 'production';
  const toolPolicyConfig = (config.tools as { allow?: string[] }) || { allow: [] };
  const hasDangerousTools = toolPolicyConfig.allow?.some((t: string) => ['exec', 'cron_manage', 'fs_write'].includes(t));
  if (isProduction && defaultSandboxConfig.scope === 'off' && hasDangerousTools) {
    logger.fatal('CRITICAL: NoopSandbox not allowed in production with dangerous tools enabled.');
    process.exit(1);
  }

  // --- Skills & Plugins ---
  const { skillRegistry, skillExecutor, pluginLoader, pluginRegistry, skillLoader } =
    await initPluginsAndSkills(config, currentDir, logger);

  // --- Agent ---
  const defaultAgentConfig: AgentConfig = {
    agentId: PRIMARY_AGENT_ID,
    name: 'Ontofelia',
    model: config.agents.defaults.model,
    workspace: config.agents.defaults.workspace,
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    memoryPolicy: { autoFlushBeforeCompaction: true, defaultConfidence: 'high', trustUntrustedContent: false },
    sessionPolicy: { scope: 'per-channel-peer' },
    enabledTools: [],
    enabledSkills: [],
    channelBindings: {} as Record<ChannelType, ChannelBinding>,
    sandbox: defaultSandboxConfig,
    mediaMaxMb: config.agents.defaults.mediaMaxMb,
    owner: 'system'
  };

  // Bootstrap dir (repo `bootstrap/`) so the `/reseed-persona` command can
  // re-apply self.ttl at runtime. currentDir is apps/gateway/dist.
  const bootstrapDir = path.resolve(currentDir, '..', '..', '..', 'bootstrap');
  const defaultAgent = new AgentRuntime(PRIMARY_AGENT_ID, defaultAgentConfig, provider, sessionStore, toolRegistry, toolPolicy, auditLog, skillRegistry, skillExecutor, pluginRegistry, config.provider as import('@ontofelia/core').ProviderConfig, knowledgeEngine, bootstrapDir);
  await defaultAgent.initialize();
  // The agent's state directory (the parent of its sessions) holds the key of the
  // digests of masked tool arguments.
  defaultAgent.setStateDir(path.dirname(agentsPath));

  const agents = new Map<string, AgentRuntime>();
  agents.set(PRIMARY_AGENT_ID, defaultAgent);

  // --- Channels ---
  const { channelRegistry, pairingStore, allowlistStore } =
    await initChannels(config, agents);

  // --- Owner notification (docs/initiative-architecture.md §7) ---
  // The governed notification layer. It backs the notify_owner tool. Constructed here (after
  // channels) because it needs the channel registry + allowlist to resolve and
  // reach the owner's Telegram chat. Delivery target resolution order:
  //   config.notifications.target ?? channels.telegram.ownerChatId
  //     ?? first telegram allowlist entry (senderId === chatId for DMs).
  // There is NO single-owner record — only the allowlist — so the last fallback
  // simply picks the first paired telegram chat.
  // Warn at most once when a proactive send finds no trustworthy owner target
  // (M4); resolveTarget runs on every delivery, so guard the log.
  let warnedNoOwnerTarget = false;
  const notificationService = new NotificationService({
    triplestore,
    registry: knowledgeEngine.registry,
    agentId: PRIMARY_AGENT_ID,
    policy: {
      maxPerDay: config.notifications.maxPerDay,
      quietHours: config.notifications.quietHours,
      minPriorityDuringQuietHours: config.notifications.minPriorityDuringQuietHours,
      timezone: config.notifications.timezone,
    },
    // Lazy: the telegram adapter may connect after this point; resolve at send.
    channel: () => channelRegistry.get('telegram') as NotificationChannelPort | undefined,
    // With the cycle off the owner is still notified; only the audit episode (part of the layer) is skipped.
    layerOn: () => defaultAgent.isLayerOn(),
    // Owner-target resolution order: notifications.target ?? telegram.ownerChatId
    // ?? telegram.ownerId ?? the SOLE telegram allowlist entry (only when no
    // ownerId is set). We deliberately do NOT fall back to
    // allowlist[0] when several users are allowlisted (M4) — that could
    // misdeliver private owner updates. When no target can be trusted, suppress
    // (reason 'no-target') and warn once that an explicit target is required.
    resolveTarget: async () => {
      const res = resolveOwnerTarget({
        configuredTarget: config.notifications.target,
        ownerChatId: config.channels.telegram?.ownerChatId,
        ownerId: config.channels.telegram?.ownerId,
        allowlistSenderIds: (await allowlistStore.list('telegram')).map((e) => e.senderId),
      });
      if (!res.target && !warnedNoOwnerTarget) {
        warnedNoOwnerTarget = true;
        logger.warn(
          res.reason === 'invalid-owner-id'
            ? 'Proactive notifications are suppressed: channels.telegram.ownerId is set but is not a ' +
                'valid Telegram user id, so nobody has owner rights. Fix channels.telegram.ownerId or set ' +
                'notifications.target or channels.telegram.ownerChatId.'
            : res.reason === 'ambiguous-allowlist'
            ? 'Proactive notifications need an explicit owner target: multiple telegram users are ' +
                'allowlisted and none is designated as owner. Set notifications.target or ' +
                'channels.telegram.ownerChatId — no notification will be delivered until then.'
            : 'Proactive notifications need an explicit owner target: no telegram owner is configured. ' +
                'Set notifications.target or channels.telegram.ownerChatId.',
        );
      }
      return res.target;
    },
  });
  // The notify_owner tool shares the same service (registered here rather than in
  // initToolRegistry because the service depends on the channel registry, which
  // is composed after the tool registry). getAllowedTools reads the registry
  // live, so a late registration is picked up on the next message.
  toolRegistry.register(new NotifyOwnerTool(notificationService));
  // list_goals reads the same grounded goal summaries as /goals, per agent.
  toolRegistry.register(new ListGoalsTool({
    openGoals: async ({ agentId, sessionId }) => agents.get(agentId)?.openGoalSummaries(sessionId),
  }));
  // Surface the "while you were away" digest on the next owner conversation.
  defaultAgent.setDigestSource(notificationService);

  // --- Scheduler ---
  const { JobScheduler, WebhookRegistry } = await import('@ontofelia/scheduler');
  const schedulerPath = path.join(os.homedir(), '.ontofelia', 'scheduler');
  const scheduler = new JobScheduler(schedulerPath);
  await scheduler.load();

  // --- Initiative runtime (docs/initiative-architecture.md §5–§7) ---
  // Governed autonomy: goal wakes are scheduled as `initiative-<goalUri>`
  // one-time jobs and handled here. Gated by the flagInitiative kill switch
  // (default OFF), enforced inside InitiativeService before any dispatch.
  const initiativeOrigin: SessionOrigin = {
    channel: 'system',
    chatType: 'initiative',
    senderId: 'initiative',
    accountId: 'initiative',
  };
  const initiativeSessionPort: InitiativeSessionPort = {
    async resolveGoalSession(goalKey: string, cap: number): Promise<string> {
      const key = `initiative:${goalKey}`;
      let rec = await sessionStore.getOrCreateSessionByKey(PRIMARY_AGENT_ID, key, initiativeOrigin);
      if (rec.messageCount >= cap) {
        await sessionStore
          .appendTranscript(rec.sessionId, {
            timestamp: new Date().toISOString(),
            role: 'system',
            content: `[initiative] goal session archived at transcript cap (${cap} entries)`,
            channel: 'system',
            senderId: 'initiative',
          })
          .catch(() => undefined);
        await sessionStore.updateSession(rec.sessionId, { status: 'archived' });
        rec = await sessionStore.getOrCreateSessionByKey(PRIMARY_AGENT_ID, key, initiativeOrigin);
      }
      return rec.sessionId;
    },
    async archiveGoalSession(goalKey: string): Promise<void> {
      const key = `initiative:${goalKey}`;
      const rec = await sessionStore.getActiveSessionByKey(PRIMARY_AGENT_ID, key);
      if (rec) await sessionStore.updateSession(rec.sessionId, { status: 'archived' });
    },
  };
  const initiativeService = new InitiativeService({
    triplestore,
    registry: knowledgeEngine.registry,
    agentId: PRIMARY_AGENT_ID,
    scheduler,
    dispatch: async (envelope) => {
      await defaultAgent.handleMessage(envelope);
    },
    session: initiativeSessionPort,
  });

  // arm_goal gives an owner-requested goal a mandate and a wake, then schedules
  // the wake through the InitiativeService (docs/initiative-architecture.md §9).
  toolRegistry.register(new ArmGoalTool({
    arm: async (req) =>
      agents.get(req.agentId)?.armGoal(req, (goal) => initiativeService.registerGoalWake(goal)),
  }));

  // update_goal_step records progress on a goal; an unattended initiative cycle
  // may touch only the goal it was woken for (docs/initiative-architecture.md §9).
  toolRegistry.register(new UpdateGoalStepTool({
    update: async (req) => agents.get(req.agentId)?.updateGoalStep(req, (goal) => initiativeService.registerGoalWake(goal)),
  }));

  // The self-model was derived at initialize(), before the tools above existed:
  // derive it again now that the registry is complete (a no-op with the
  // self-model flag off). Later changes are picked up before the next cycle.
  await defaultAgent
    .seedDerivedSelfModelIfEnabled()
    .catch((e) => logger.warn('Self-model derivation after tool registration failed: ' + (e as Error).message));

  // The weekly metacognitive scan runs the worldview reflection for the owner
  // with the same conflict detector the reflection endpoint uses.
  defaultAgent.setConflictDetector(conflictDetector);

  scheduler.onJob(async (job) => {
    // Reasoning catch-up: a direct engine call, no agent session. A no-op
    // unless the reasoning gate left the inferred graphs stale.
    if (job.name === REASONING_CATCHUP_JOB) {
      await runReasoningCatchupJob(knowledgeEngine, resolveAgentId(job.agentId), logger);
      return;
    }
    // Initiative wakes are routed to the InitiativeService, which enforces the
    // kill switch and runaway guards before running any cycle.
    if (job.name.startsWith(INITIATIVE_JOB_PREFIX)) {
      const goalUri = InitiativeService.parseGoalUri(job.name);
      if (goalUri) {
        try {
          await initiativeService.onWake(goalUri);
        } catch (e) {
          logger.error(`Initiative wake error for ${goalUri}: ${e}`);
        }
      }
      return;
    }
    const agent = agents.get(resolveAgentId(job.agentId));
    if (!agent) return;
    const envelope: MessageEnvelope = {
      id: crypto.randomUUID(),
      channel: 'cron',
      accountId: 'system',
      chatType: 'cron',
      sender: { id: 'scheduler', channelPrefix: 'cron', isOwner: true },
      timestamp: new Date().toISOString(),
      text: job.prompt,
      mentions: [],
      attachments: [],
      routingHints: { forceNewSession: true }
    };
    try {
      await agent.handleMessage(envelope);
    } catch (e) {
      logger.error(`Cron job error for agent ${agent.agentId}: ${e}`);
    }
  });
  scheduler.start();

  // Downtime recovery (design §5.2): one scan re-registers future goal wakes
  // and fires overdue ones (guarded). No recurring tick. Best-effort — a failed
  // recovery must never block gateway startup.
  initiativeService.recoverOnStart().catch((e) => {
    logger.error(`Initiative downtime recovery failed: ${(e as Error).message}`);
  });

  // --- Cognitive-architecture background jobs (Phase H) ---
  // Each job drives an idempotent `/cog` maintenance command. They are
  // registered once (idempotent by name) and run on a cron cadence, but the
  // underlying work is itself gated by per-agent cognitive flags (retention /
  // procedural / metacognition), so a fresh install fires no-ops until an
  // operator opts in. Individually disableable/removable via the cron API.
  const cogJobDefaults = [
    { name: 'cog.retention', cron: '0 3 * * *', prompt: '/cog retain' },
    { name: 'cog.consolidation', cron: '0 */6 * * *', prompt: '/cog consolidate' },
    { name: 'cog.cleanup', cron: '30 3 * * *', prompt: '/cog cleanup' },
    { name: 'cog.consolidate-episodes', cron: '45 3 * * *', prompt: '/cog consolidate-episodes' },
    { name: 'cog.metacog-scan', cron: '0 4 * * 0', prompt: '/cog scan' },
  ];
  const existingCogNames = new Set(scheduler.listCronJobs().map((j) => j.name));
  // Reasoning catch-up (off in effect until the owner sets reasoning/asyncThreshold).
  if (!existingCogNames.has(REASONING_CATCHUP_DEFAULT.name)) {
    try {
      await scheduler.addCronJob({ ...REASONING_CATCHUP_DEFAULT, agentId: PRIMARY_AGENT_ID, enabled: true });
      logger.info(`Registered background job: ${REASONING_CATCHUP_DEFAULT.name} (${REASONING_CATCHUP_DEFAULT.cron})`);
    } catch (e) {
      logger.error(`Failed to register ${REASONING_CATCHUP_DEFAULT.name}: ${(e as Error).message}`);
    }
  }
  for (const def of cogJobDefaults) {
    if (existingCogNames.has(def.name)) continue;
    try {
      await scheduler.addCronJob({
        name: def.name,
        cron: def.cron,
        agentId: PRIMARY_AGENT_ID,
        prompt: def.prompt,
        enabled: true,
      });
      logger.info(`Registered cognitive background job: ${def.name} (${def.cron})`);
    } catch (e) {
      logger.error(`Failed to register cognitive job ${def.name}: ${(e as Error).message}`);
    }
  }

  const webhookRegistry = new WebhookRegistry(schedulerPath);
  await webhookRegistry.load();

  // --- Fastify Server ---
  const fastify = Fastify({
    logger: { level: 'info', redact: ['gateway.token', 'agents[*].apiKey'] }
  });

  await fastify.register(fastifyWebsocket);
  await fastify.register(fastifyMultipart);

  // Global Auth Hook
  // The decision is taken on the route the router actually matched, never on the raw URL:
  // the router decodes percent-encoding, so string checks on request.url can be bypassed.
  fastify.addHook('onRequest', async (request, reply) => {
    const pattern = request.routeOptions?.url;
    if (typeof pattern === 'string' && pattern !== '' && pattern !== '/*') {
      // A concrete route matched: exempt only the explicitly public patterns.
      if (pattern === '/api/health') return;
      if (pattern === '/ws' || pattern === '/ws/node') return;
      if (pattern.startsWith('/canvas/media/')) return;
      if (pattern.startsWith('/webhooks/')) return;
      if (!pattern.startsWith('/api/')) return;
    } else if (!isApiPath(request.url)) {
      // No concrete route (not found or static wildcard) and the decoded path is not under /api:
      // no API handler can run, the not-found handler decides.
      return;
    }

    if (config.gateway.auth.tokenRequired) {
      const authHeader = request.headers.authorization;
      if (!authHeader || !authHeader.startsWith('Bearer ') || !safeCompareSecret(authHeader.split(' ')[1], config.gateway.token)) {
        reply.code(401).send({ error: 'Unauthorized' });
        return;
      }
    }
  });

  // Static UI files
  const webUiDist = path.resolve(currentDir, '..', '..', 'web-ui', 'dist');
  if (fs.existsSync(webUiDist)) {
    await registerWebUi(fastify, webUiDist);
  }

  // Cleanup hook
  fastify.addHook('onClose', async () => {
    await closeGatewayResources({
      channelRegistry, scheduler, agents: agents.values(), sessionStore, triplestore, fusekiWatchdog, fusekiManager,
    });
  });

  // --- Register Route Modules ---
  const ctx: GatewayContext = {
    config, sessionStore, provider, mediaStore, signedUrlService, mimeDetector,
    nodeRegistry, triplestore, fusekiManager, knowledgeEngine, ontologyManager,
    conflictDetector, reflectionRunner, toolRegistry, channelRegistry, pairingStore,
    allowlistStore, skillLoader, skillRegistry, skillExecutor,
    pluginLoader, pluginRegistry, scheduler, webhookRegistry, sandboxAdapter,
    agents, ontologyBasePath, initiativeService
  };

  const { default: authRoutes } = await import('./routes/auth.js');
  const { default: memoryRoutes } = await import('./routes/memory.js');
  const { default: agentRoutes } = await import('./routes/agent.js');
  const { default: systemRoutes } = await import('./routes/system.js');
  const { default: adminRoutes } = await import('./routes/admin.js');
  const { default: mediaRoutes } = await import('./routes/media.js');
  const { default: wsChatRoutes } = await import('./ws/chat.js');
  const { default: wsTerminalRoutes } = await import('./ws/terminal.js');

  await fastify.register(authRoutes, ctx);
  await fastify.register(memoryRoutes, ctx);
  await fastify.register(agentRoutes, ctx);
  await fastify.register(systemRoutes, ctx);
  await fastify.register(adminRoutes, ctx);
  await fastify.register(mediaRoutes, ctx);
  await fastify.register(wsChatRoutes, ctx);
  await fastify.register(wsTerminalRoutes, ctx);

  // --- Listen ---
  const host = config.gateway.bind === 'loopback' ? '127.0.0.1' : '0.0.0.0';

  if (config.gateway.bind !== 'loopback' && (!config.gateway.token || config.gateway.token.trim() === '')) {
    throw new Error('Gateway token is required for non-loopback bindings. Run ontofelia onboard to generate one.');
  }

  try {
    await fastify.listen({ port: config.gateway.port, host });
    logger.info(`Ontofelia Gateway listening on ${host}:${config.gateway.port}`);
  } catch (err) {
    fastify.log.error(err);
    throw err;
  }

  return fastify;
}
