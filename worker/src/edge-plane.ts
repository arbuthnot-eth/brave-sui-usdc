/**
 * Cloudflare Edge Plane: Durable Object SQLite + live colo / Workers AI status.
 */
import {
  catalogWorkersAiGemma,
  toWorkersAiModelCard,
} from '../../src/shared/workers-ai-gemma';
import {
  EDGE_SQLITE_TABLES,
  MemoryEdgeStore,
  SqlEdgeStore,
  edgeDoName,
  nextEdgeAlarmMs,
  type EdgeLeaseRecord,
  type EdgeStore,
  type FirewallAuditRecord,
  type SqlExec,
  type TankLedgerRecord,
  type X402ReceiptRecord,
  type FeatureFlagRecord,
} from './edge-store';
import type { StrawmanEnv } from './strawman-agent-do';
import { ATLAS_LEGACY_SERVICE, ATLAS_NAME, ATLAS_SERVICE } from '../../src/shared/atlas';

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

export const EDGE_STATUS_DO_NAME = 'cf-edge-status';

export interface CfRequestHints {
  colo?: string;
  region?: string;
  country?: string;
  city?: string;
  asOrganization?: string;
}

export function requestCf(request: Request): CfRequestHints {
  const cf = (request as Request & { cf?: CfRequestHints }).cf;
  return {
    colo: cf?.colo,
    region: cf?.region,
    country: cf?.country,
    city: cf?.city,
    asOrganization: cf?.asOrganization,
  };
}

export function attachEdgeHeaders(response: Response, request: Request, env?: StrawmanEnv | null): Response {
  if (response.status === 101) return response;
  const headers = new Headers(response.headers);
  headers.set('X-Edge-Colo', requestCf(request).colo ?? 'local');
  headers.set('X-Durable-Object-SQLite', env?.STRAWMAN_AGENTS ? EDGE_SQLITE_TABLES.join(',') : '0');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export function edgeStoreFromSql(sql: SqlExec | undefined | null, fallback?: EdgeStore): EdgeStore {
  if (sql) return new SqlEdgeStore(sql);
  return fallback ?? new MemoryEdgeStore();
}

export function doSql(storage: DurableObjectStorage): SqlExec | undefined {
  const sql = (storage as DurableObjectStorage & { sql?: SqlExec }).sql;
  return sql;
}

export async function scheduleEdgeAlarm(storage: DurableObjectStorage, store: EdgeStore, now: number, tankScheduleAt?: number | null): Promise<number | null> {
  const next = nextEdgeAlarmMs(store, now, tankScheduleAt);
  if (next != null) await storage.setAlarm(next);
  return next;
}

export async function handleEdgeDoRequest(input: {
  request: Request;
  store: EdgeStore;
  storage?: DurableObjectStorage;
  now?: number;
  tankScheduleAt?: number | null;
}): Promise<Response | null> {
  const url = new URL(input.request.url);
  if (!url.pathname.startsWith('/internal/edge/')) return null;
  const now = input.now ?? Date.now();
  const store = input.store;
  const path = url.pathname.replace(/\/+$/, '');

  if (input.request.method === 'GET' && path.endsWith('/status')) {
    const expired = store.expireDueLeases(now);
    const alarm = input.storage
      ? await scheduleEdgeAlarm(input.storage, store, now, input.tankScheduleAt)
      : store.nextLeaseExpiryMs(now);
    return Response.json({
      ok: true,
      durableObjects: true,
      sqliteTables: EDGE_SQLITE_TABLES,
      alarms: true,
      alarm,
      expired: expired.expired,
      health: store.health(now),
    }, { headers: JSON_HEADERS });
  }

  if (input.request.method === 'POST' && path.endsWith('/leases')) {
    const row = await input.request.json() as EdgeLeaseRecord;
    if (!row?.lease_id) return Response.json({ ok: false, error: 'lease_id required' }, { status: 400, headers: JSON_HEADERS });
    store.expireDueLeases(now);
    store.insertLease(row);
    const alarm = input.storage ? await scheduleEdgeAlarm(input.storage, store, now, input.tankScheduleAt) : store.nextLeaseExpiryMs(now);
    return Response.json({ ok: true, lease: store.getLease(row.lease_id), alarm }, { headers: JSON_HEADERS });
  }

  if (input.request.method === 'GET' && path.endsWith('/leases')) {
    store.expireDueLeases(now);
    const id = url.searchParams.get('id');
    const payer = url.searchParams.get('owner') ?? url.searchParams.get('payer') ?? undefined;
    if (id) {
      const lease = store.getLease(id);
      if (!lease) return Response.json({ ok: false, error: 'Lease not found.' }, { status: 404, headers: JSON_HEADERS });
      return Response.json({ ok: true, lease }, { headers: JSON_HEADERS });
    }
    return Response.json({ ok: true, leases: store.listLeases(payer) }, { headers: JSON_HEADERS });
  }

  if (input.request.method === 'POST' && path.endsWith('/receipts')) {
    const row = await input.request.json() as X402ReceiptRecord;
    if (!row?.digest) return Response.json({ ok: false, error: 'digest required' }, { status: 400, headers: JSON_HEADERS });
    const result = store.putReceipt(row);
    return Response.json({ ok: true, inserted: result.inserted, receipt: store.getReceipt(row.digest), replay: !result.inserted }, { headers: JSON_HEADERS });
  }

  if (input.request.method === 'POST' && path.endsWith('/tank')) {
    const row = await input.request.json() as TankLedgerRecord;
    if (!row?.wallet) return Response.json({ ok: false, error: 'wallet required' }, { status: 400, headers: JSON_HEADERS });
    store.upsertTank(row);
    return Response.json({ ok: true, tank: store.getTank(row.wallet) }, { headers: JSON_HEADERS });
  }

  if (input.request.method === 'POST' && path.endsWith('/firewall')) {
    const row = await input.request.json() as FirewallAuditRecord;
    if (!row?.id || !row.wallet) return Response.json({ ok: false, error: 'id and wallet required' }, { status: 400, headers: JSON_HEADERS });
    store.appendFirewallAudit(row);
    return Response.json({ ok: true, audit: row }, { headers: JSON_HEADERS });
  }

  if (input.request.method === 'GET' && path.endsWith('/flags')) {
    return Response.json({ ok: true, flags: store.listFlags() }, { headers: JSON_HEADERS });
  }

  if ((input.request.method === 'POST' || input.request.method === 'PUT') && path.endsWith('/flags')) {
    const body = await input.request.json() as { flags?: FeatureFlagRecord[]; key?: string; enabled?: boolean; updated_by?: string; note?: string };
    const rows = body.flags ?? (body.key ? [{
      key: body.key,
      enabled: Boolean(body.enabled),
      updated_at: now,
      updated_by: body.updated_by ?? 'kill-switch',
      note: body.note ?? 'rollback',
    }] : []);
    if (rows.length === 0) return Response.json({ ok: false, error: 'flag key required' }, { status: 400, headers: JSON_HEADERS });
    for (const row of rows) {
      if (!row.key) continue;
      store.upsertFlag({
        key: row.key,
        enabled: Boolean(row.enabled),
        updated_at: row.updated_at ?? now,
        updated_by: row.updated_by ?? 'kill-switch',
        note: row.note ?? '',
      });
    }
    return Response.json({ ok: true, flags: store.listFlags() }, { headers: JSON_HEADERS });
  }

  return Response.json({ ok: false, error: 'Unknown edge route' }, { status: 404, headers: JSON_HEADERS });
}

export async function fetchEdgeDo(
  env: StrawmanEnv,
  name: string,
  path: string,
  init?: RequestInit,
): Promise<Response | null> {
  if (!env.STRAWMAN_AGENTS) return null;
  const stub = env.STRAWMAN_AGENTS.get(env.STRAWMAN_AGENTS.idFromName(name));
  return stub.fetch(new Request(`https://edge.internal${path}`, init));
}

export async function persistLeaseInDurableObject(
  env: StrawmanEnv,
  lease: EdgeLeaseRecord,
): Promise<{ persisted: boolean; alarm?: number | null }> {
  const response = await fetchEdgeDo(env, edgeDoName(lease.payer), '/internal/edge/leases', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(lease),
  });
  if (!response) return { persisted: false };
  const body = await response.json() as { alarm?: number | null };
  return { persisted: response.ok, alarm: body.alarm };
}

export async function persistReceiptInDurableObject(env: StrawmanEnv, receipt: X402ReceiptRecord): Promise<{ persisted: boolean; inserted?: boolean }> {
  const response = await fetchEdgeDo(env, edgeDoName(receipt.payer), '/internal/edge/receipts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(receipt),
  });
  if (!response) return { persisted: false };
  const body = await response.json() as { inserted?: boolean };
  return { persisted: response.ok, inserted: body.inserted };
}

export async function loadLeasesFromDurableObject(
  env: StrawmanEnv,
  query: { id?: string; owner?: string },
): Promise<{ lease?: EdgeLeaseRecord; leases?: EdgeLeaseRecord[] } | null> {
  const name = edgeDoName(query.owner);
  const params = new URLSearchParams();
  if (query.id) params.set('id', query.id);
  if (query.owner) params.set('owner', query.owner);
  const response = await fetchEdgeDo(env, name, `/internal/edge/leases?${params.toString()}`);
  if (!response || !response.ok) return null;
  return await response.json() as { lease?: EdgeLeaseRecord; leases?: EdgeLeaseRecord[] };
}

export async function handleEdgeStatus(request: Request, env: StrawmanEnv): Promise<Response> {
  const cf = requestCf(request);
  let sqliteHealthy = Boolean(env.STRAWMAN_AGENTS);
  let alarm: number | null = null;
  let health: ReturnType<EdgeStore['health']> | undefined;
  if (env.STRAWMAN_AGENTS) {
    try {
      const response = await fetchEdgeDo(env, EDGE_STATUS_DO_NAME, '/internal/edge/status');
      if (response?.ok) {
        const body = await response.json() as { alarm?: number | null; health?: ReturnType<EdgeStore['health']> };
        alarm = body.alarm ?? null;
        health = body.health;
        sqliteHealthy = true;
      } else {
        sqliteHealthy = false;
      }
    } catch {
      sqliteHealthy = false;
    }
  }
  const workersAi = Boolean(env.AI);
  const models = catalogWorkersAiGemma().map(toWorkersAiModelCard);
  return Response.json({
    ok: true,
    name: ATLAS_NAME,
    service: ATLAS_SERVICE,
    legacyService: ATLAS_LEGACY_SERVICE,
    colo: cf.colo ?? 'local',
    region: cf.region ?? null,
    country: cf.country ?? null,
    durableObjects: Boolean(env.STRAWMAN_AGENTS),
    sqliteTables: [...EDGE_SQLITE_TABLES],
    sqliteHealthy,
    alarms: true,
    alarm,
    kv: Boolean(env.AGENT_STORE),
    workersAi,
    workersAiBinding: workersAi ? 'AI' : null,
    googleGemmaModels: models,
    health,
  });
}
