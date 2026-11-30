/**
 * Strawman agent runtime: native Durable Object with KV fallback.
 *
 * Prefer `STRAWMAN_AGENTS` (SQLite-backed Durable Object) when the binding
 * is present. If a live deploy cannot attach the migration, every route
 * automatically falls back to `AGENT_STORE` so the Worker stays green.
 *
 * Routes (plural `/api/agents/:agentCapId/*`, distinct from `/api/agent/*`):
 *   GET/POST /api/agents/:id/chat     — HTTP chat (WebSocket upgrade when asked)
 *   GET      /api/agents/:id/state    — conversation, spend, schedule, cache
 *   POST     /api/agents/:id/schedule — persist a tank auto-refill watch
 */

import { getPublicTank } from './gas-tank';
import { runAiChat } from './ai-chat';
import { doSql, edgeStoreFromSql, handleEdgeDoRequest, scheduleEdgeAlarm } from './edge-plane';

export const STRAWMAN_DO_CLASS = 'StrawmanAgentDO';
export const STRAWMAN_DO_BINDING = 'STRAWMAN_AGENTS';
export const STRAWMAN_DO_MIGRATION_TAG = 'v1-strawman-agent-do';

const STATE_KEY = 'state';
const KV_PREFIX = 'agent-runtime:';

export interface StrawmanLogEntry {
  at: number;
  type: 'chat' | 'schedule' | 'alarm' | 'audit' | 'lookup';
  detail: string;
}

export interface StrawmanSchedule {
  thresholdUsdcUnits: string;
  intervalMs: number;
  owner?: string;
  lastRunAt?: number;
}

export interface StrawmanRuntimeState {
  agentCapId: string;
  log: StrawmanLogEntry[];
  schedule?: StrawmanSchedule;
  lookupCache: Record<string, { at: number; payload: unknown }>;
  spentUsdcUnits: string;
  durable: boolean;
}

export interface RuntimeStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export interface StrawmanEnv {
  AGENT_STORE?: KVNamespace;
  STRAWMAN_AGENTS?: DurableObjectNamespace;
  AI?: { run: (model: string, input: unknown) => Promise<unknown> };
  OPENROUTER_API_KEY?: string;
}

const memoryRuntime = new Map<string, string>();

export function resetStrawmanRuntime(): void {
  memoryRuntime.clear();
}

export function strawmanRuntimeEnabled(env?: StrawmanEnv | null): 'durable-object' | 'kv' | 'memory' {
  if (env?.STRAWMAN_AGENTS) return 'durable-object';
  if (env?.AGENT_STORE) return 'kv';
  return 'memory';
}

export function kvRuntimeStore(env?: StrawmanEnv | null): RuntimeStore {
  if (env?.AGENT_STORE) {
    return {
      get: (key) => env.AGENT_STORE!.get(key),
      put: (key, value) => env.AGENT_STORE!.put(key, value),
    };
  }
  return {
    async get(key) {
      return memoryRuntime.get(key) ?? null;
    },
    async put(key, value) {
      memoryRuntime.set(key, value);
    },
  };
}

function doStorageStore(storage: DurableObjectStorage): RuntimeStore {
  return {
    get: async (key) => (await storage.get<string>(key)) ?? null,
    put: async (key, value) => {
      await storage.put(key, value);
    },
  };
}

export function emptyRuntimeState(agentCapId: string, durable: boolean): StrawmanRuntimeState {
  return { agentCapId, log: [], lookupCache: {}, spentUsdcUnits: '0', durable };
}

export async function loadRuntimeState(store: RuntimeStore, agentCapId: string, durable: boolean): Promise<StrawmanRuntimeState> {
  const raw = await store.get(durable ? STATE_KEY : KV_PREFIX + agentCapId);
  if (!raw) return emptyRuntimeState(agentCapId, durable);
  try {
    const parsed = JSON.parse(raw) as StrawmanRuntimeState;
    return {
      agentCapId,
      log: Array.isArray(parsed.log) ? parsed.log : [],
      schedule: parsed.schedule,
      lookupCache: parsed.lookupCache ?? {},
      spentUsdcUnits: parsed.spentUsdcUnits ?? '0',
      durable,
    };
  } catch {
    return emptyRuntimeState(agentCapId, durable);
  }
}

export async function saveRuntimeState(store: RuntimeStore, state: StrawmanRuntimeState): Promise<void> {
  const key = state.durable ? STATE_KEY : KV_PREFIX + state.agentCapId;
  const trimmed: StrawmanRuntimeState = {
    ...state,
    log: state.log.slice(-200),
  };
  await store.put(key, JSON.stringify(trimmed));
}

export function parseAgentRoute(pathname: string): { agentCapId: string; action: 'chat' | 'state' | 'schedule' } | null {
  const match = pathname.match(/^\/api\/agents\/([^/]+)\/(chat|state|schedule)$/);
  if (!match) return null;
  return { agentCapId: decodeURIComponent(match[1]), action: match[2] as 'chat' | 'state' | 'schedule' };
}

export async function maybeRunSchedule(
  state: StrawmanRuntimeState,
  env: StrawmanEnv,
  now = Date.now(),
): Promise<StrawmanRuntimeState> {
  const schedule = state.schedule;
  if (!schedule) return state;
  if (schedule.lastRunAt && now - schedule.lastRunAt < schedule.intervalMs) return state;
  let detail = 'Scheduled Gas & IKA Tank check ran; no owner was bound.';
  if (schedule.owner) {
    try {
      const tank = await getPublicTank(schedule.owner, env);
      if (!tank) {
        detail = `Scheduled Gas & IKA Tank check ran; no tank is configured for ${schedule.owner}.`;
      } else {
        const remaining = BigInt(tank.remainingUsdcUnits);
        const threshold = BigInt(schedule.thresholdUsdcUnits);
        detail = remaining < threshold
          ? `Tank auto-refill suggested: remaining ${remaining} USDC units is below threshold ${threshold}.`
          : `Tank check ok: remaining ${remaining} USDC units is at or above threshold ${threshold}.`;
      }
    } catch (error) {
      detail = `Tank check failed: ${error instanceof Error ? error.message : 'unknown error'}`;
    }
  }
  state.schedule = { ...schedule, lastRunAt: now };
  state.log.push({ at: now, type: 'alarm', detail });
  return state;
}

export async function handleAgentRuntime(input: {
  request: Request;
  agentCapId: string;
  action: 'chat' | 'state' | 'schedule';
  store: RuntimeStore;
  env: StrawmanEnv;
  durable: boolean;
  now?: number;
  cors?: Headers;
}): Promise<Response> {
  const now = input.now ?? Date.now();
  const headers = new Headers(input.cors ?? { 'content-type': 'application/json' });
  let state = await loadRuntimeState(input.store, input.agentCapId, input.durable);
  state = await maybeRunSchedule(state, input.env, now);

  if (input.action === 'state' && input.request.method === 'GET') {
    await saveRuntimeState(input.store, state);
    return new Response(JSON.stringify({
      ok: true,
      agentCapId: input.agentCapId,
      runtime: strawmanRuntimeEnabled(input.env),
      durable: input.durable,
      state,
    }), { status: 200, headers });
  }

  if (input.action === 'schedule' && (input.request.method === 'POST' || input.request.method === 'PUT')) {
    let body: { thresholdUsdcUnits?: string; intervalMs?: number; owner?: string };
    try {
      body = (await input.request.json()) as typeof body;
    } catch {
      return new Response(JSON.stringify({ ok: false, error: 'Invalid JSON body' }), { status: 400, headers });
    }
    const intervalMs = Number(body.intervalMs ?? 60 * 60 * 1000);
    if (!Number.isFinite(intervalMs) || intervalMs < 5_000) {
      return new Response(JSON.stringify({ ok: false, error: 'intervalMs must be at least 5 seconds' }), { status: 400, headers });
    }
    state.schedule = {
      thresholdUsdcUnits: body.thresholdUsdcUnits ?? '5000000',
      intervalMs,
      owner: body.owner,
    };
    state.log.push({ at: now, type: 'schedule', detail: `Watching tank threshold ${state.schedule.thresholdUsdcUnits} every ${intervalMs}ms` });
    await saveRuntimeState(input.store, state);
    return new Response(JSON.stringify({ ok: true, schedule: state.schedule, runtime: strawmanRuntimeEnabled(input.env) }), { status: 200, headers });
  }

  if (input.action === 'chat' && input.request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
    await saveRuntimeState(input.store, state);
    return upgradeAgentSocket(input.agentCapId, input.env, state);
  }

  if (input.action === 'chat' && (input.request.method === 'POST' || input.request.method === 'GET')) {
    const message = input.request.method === 'GET'
      ? new URL(input.request.url).searchParams.get('message') ?? ''
      : ((await safeBody(input.request))?.message ?? '');
    if (!message.trim()) {
      return new Response(JSON.stringify({ ok: false, error: 'Missing message' }), { status: 400, headers });
    }
    const result = await runAiChat({
      message,
      agentCapId: input.agentCapId,
      env: input.env as Env,
    });
    state.log.push({ at: now, type: 'chat', detail: message.slice(0, 240) });
    state.log.push({ at: now, type: 'audit', detail: result.answer.slice(0, 240) });
    await saveRuntimeState(input.store, state);
    return new Response(JSON.stringify({
      ...result,
      ok: true,
      agentCapId: input.agentCapId,
      runtime: strawmanRuntimeEnabled(input.env),
    }), { status: 200, headers });
  }

  return new Response(JSON.stringify({ ok: false, error: 'Method not allowed' }), { status: 405, headers });
}

export async function routeStrawmanAgent(
  request: Request,
  env: StrawmanEnv,
  cors: Headers,
  now?: number,
): Promise<Response | null> {
  const url = new URL(request.url);
  const route = parseAgentRoute(url.pathname);
  if (!route) return null;
  if (env.STRAWMAN_AGENTS) {
    const stub = env.STRAWMAN_AGENTS.get(env.STRAWMAN_AGENTS.idFromName(route.agentCapId));
    return stub.fetch(request);
  }
  return handleAgentRuntime({
    request,
    agentCapId: route.agentCapId,
    action: route.action,
    store: kvRuntimeStore(env),
    env,
    durable: false,
    now,
    cors,
  });
}

/**
 * Native Durable Object. Wrangler migration: `new_sqlite_classes: ["StrawmanAgentDO"]`.
 * The `agents` package is intentionally not a Worker/extension dependency.
 */
export class StrawmanAgentDO {
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: StrawmanEnv,
  ) {
    void this.ctx.blockConcurrencyWhile(async () => {
      const sql = doSql(this.ctx.storage);
      if (sql) edgeStoreFromSql(sql);
    });
  }

  private edgeStore() {
    return edgeStoreFromSql(doSql(this.ctx.storage));
  }

  async fetch(request: Request): Promise<Response> {
    const now = Date.now();
    const kv = doStorageStore(this.ctx.storage);
    const state = await loadRuntimeState(kv, this.ctx.id.toString(), true);
    const tankScheduleAt = state.schedule ? now + state.schedule.intervalMs : null;
    const edge = await handleEdgeDoRequest({
      request,
      store: this.edgeStore(),
      storage: this.ctx.storage,
      now,
      tankScheduleAt,
    });
    if (edge) return edge;
    const url = new URL(request.url);
    const route = parseAgentRoute(url.pathname) ?? { agentCapId: this.ctx.id.toString(), action: 'state' as const };
    const cors = new Headers({ 'content-type': 'application/json', 'cache-control': 'no-store' });
    return handleAgentRuntime({
      request,
      agentCapId: route.agentCapId,
      action: route.action,
      store: kv,
      env: this.env,
      durable: true,
      cors,
    });
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const edge = this.edgeStore();
    edge.expireDueLeases(now);
    const kv = doStorageStore(this.ctx.storage);
    let state = await loadRuntimeState(kv, this.ctx.id.toString(), true);
    state = await maybeRunSchedule(state, this.env, now);
    await saveRuntimeState(kv, state);
    const tankScheduleAt = state.schedule ? now + state.schedule.intervalMs : null;
    await scheduleEdgeAlarm(this.ctx.storage, edge, now, tankScheduleAt);
  }
}

function upgradeAgentSocket(agentCapId: string, env: StrawmanEnv, state: StrawmanRuntimeState): Response {
  const pairCtor = (globalThis as { WebSocketPair?: new () => { 0: WebSocket; 1: WebSocket } }).WebSocketPair;
  if (!pairCtor) {
    return new Response(JSON.stringify({
      ok: false,
      error: 'WebSocket upgrades require the Durable Object or a Workers runtime',
      agentCapId,
      hint: 'POST /api/agents/:id/chat for HTTP chat',
    }), { status: 426, headers: { 'content-type': 'application/json' } });
  }
  const pair = new pairCtor();
  const client = pair[0];
  const server = pair[1];
  server.accept();
  server.send(JSON.stringify({
    ok: true,
    type: 'hello',
    agentCapId,
    runtime: strawmanRuntimeEnabled(env),
    logBytes: state.log.length,
  }));
  server.addEventListener('message', (event: MessageEvent) => {
    const text = typeof event.data === 'string' ? event.data : '';
    void runAiChat({ message: text, agentCapId, env: env as Env }).then((result) => {
      server.send(JSON.stringify({ ...result, ok: true, type: 'chat' }));
    }).catch((error: unknown) => {
      server.send(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : 'chat failed' }));
    });
  });
  return new Response(null, { status: 101, webSocket: client } as ResponseInit);
}

async function safeBody(request: Request): Promise<{ message?: string } | null> {
  try {
    return (await request.json()) as { message?: string };
  } catch {
    return null;
  }
}
