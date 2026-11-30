/**
 * Atlas production observability: request tracing, Prometheus metrics, SLOs/SLIs.
 * Counters live in the isolate (and are merged with Durable Object gauges when present).
 */
import {
  ATLAS_API_VERSION,
  ATLAS_SLO,
  formatPrometheusText,
  mergeAtlasFlags,
  newAtlasRequestId,
  type AtlasFlagKey,
  type AtlasFeatureFlag,
  type PrometheusSample,
} from '../../src/shared/atlas';
import { attachEdgeHeaders, fetchEdgeDo, requestCf, type CfRequestHints } from './edge-plane';
import { EDGE_SQLITE_TABLES, type FirewallDecision } from './edge-store';
import type { StrawmanEnv } from './strawman-agent-do';

const LATENCY_WINDOW = 256;
const requests = new Map<string, number>();
const firewallDecisions = new Map<string, number>();
const latencies: number[] = [];
let x402Quotes = 0;
let x402Settlements = 0;
let activeLeasesGauge = 0;
let totalRequests = 0;
let failedRequests = 0;

export function resetAtlasObservability(): void {
  requests.clear();
  firewallDecisions.clear();
  latencies.length = 0;
  x402Quotes = 0;
  x402Settlements = 0;
  activeLeasesGauge = 0;
  totalRequests = 0;
  failedRequests = 0;
}

export function normalizeAtlasRoute(pathname: string): string {
  if (pathname === '/') return '/';
  return pathname
    .replace(/\/api\/agents\/[^/]+/g, '/api/agents/:id')
    .replace(/\/api\/agent\/[^/]+/g, '/api/agent/:id')
    .replace(/\/api\/tank\/[^/]+/g, '/api/tank/:owner')
    .replace(/\/api\/bounties\/[^/]+/g, '/api/bounties/:id')
    .replace(/\/api\/walrus\/blobs\/[^/]+/g, '/api/walrus/blobs/:id')
    .replace(/\/+$/, '') || '/';
}

function bump(map: Map<string, number>, key: string, by = 1): void {
  map.set(key, (map.get(key) ?? 0) + by);
}

export function recordHttpObservation(input: { method: string; path: string; status: number; latencyMs: number }): void {
  const route = normalizeAtlasRoute(input.path);
  bump(requests, `${input.method.toUpperCase()}|${route}|${input.status}`);
  totalRequests += 1;
  if (input.status >= 500) failedRequests += 1;
  latencies.push(input.latencyMs);
  if (latencies.length > LATENCY_WINDOW) latencies.shift();
}

export function recordFirewallDecision(decision: FirewallDecision | 'allow' | 'require-step-up' | 'block'): void {
  const normalized = decision === 'allow' || decision === 'ALLOW'
    ? 'ALLOW'
    : decision === 'block' || decision === 'BLOCK'
      ? 'BLOCK'
      : 'REQUIRE_STEP_UP';
  bump(firewallDecisions, normalized);
}

export function recordX402Quote(): void {
  x402Quotes += 1;
}

export function recordX402Settlement(): void {
  x402Settlements += 1;
}

export function setActiveLeasesGauge(count: number): void {
  activeLeasesGauge = count;
}

export function percentile(samples: number[], p: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

export function currentAvailabilitySli(): number {
  if (totalRequests === 0) return 1;
  return (totalRequests - failedRequests) / totalRequests;
}

export function prometheusSamples(extra: { activeLeases?: number } = {}): PrometheusSample[] {
  const samples: PrometheusSample[] = [];
  for (const [key, value] of requests) {
    const [method, path, status] = key.split('|');
    samples.push({
      name: 'atlas_http_requests_total',
      type: 'counter',
      help: 'Total HTTP requests handled by Atlas.',
      labels: { method, path, status },
      value,
    });
  }
  if (requests.size === 0) {
    samples.push({
      name: 'atlas_http_requests_total',
      type: 'counter',
      help: 'Total HTTP requests handled by Atlas.',
      labels: { method: 'GET', path: '/metrics', status: '200' },
      value: 0,
    });
  }
  for (const decision of ['ALLOW', 'REQUIRE_STEP_UP', 'BLOCK'] as const) {
    samples.push({
      name: 'atlas_firewall_decisions_total',
      type: 'counter',
      help: 'Local wallet firewall decisions observed at the Atlas edge.',
      labels: { decision },
      value: firewallDecisions.get(decision) ?? 0,
    });
  }
  samples.push({
    name: 'atlas_x402_quotes_total',
    type: 'counter',
    help: 'Zero-fee USDC x402 quotes issued by Atlas.',
    value: x402Quotes,
  });
  samples.push({
    name: 'atlas_x402_settlements_total',
    type: 'counter',
    help: 'Zero-fee USDC x402 settlements accepted by Atlas.',
    value: x402Settlements,
  });
  samples.push({
    name: 'atlas_active_leases',
    type: 'gauge',
    help: 'Active Google Strawman leases on the Atlas edge plane.',
    value: extra.activeLeases ?? activeLeasesGauge,
  });
  samples.push({
    name: 'atlas_slo_availability_target',
    type: 'gauge',
    help: 'Atlas availability SLO target.',
    value: ATLAS_SLO.availabilityTarget,
  });
  samples.push({
    name: 'atlas_slo_p95_latency_ms_target',
    type: 'gauge',
    help: 'Atlas p95 latency SLO target in milliseconds.',
    value: ATLAS_SLO.p95LatencyMsTarget,
  });
  samples.push({
    name: 'atlas_sli_availability',
    type: 'gauge',
    help: 'Current isolate availability SLI (1 - 5xx/total).',
    value: currentAvailabilitySli(),
  });
  samples.push({
    name: 'atlas_sli_p95_latency_ms',
    type: 'gauge',
    help: 'Current isolate p95 latency SLI in milliseconds.',
    value: percentile(latencies, 95),
  });
  return samples;
}

export function prometheusBody(extra?: { activeLeases?: number }): string {
  return formatPrometheusText(prometheusSamples(extra));
}

export function sloReport(): {
  ok: true;
  service: 'atlas';
  apiVersion: typeof ATLAS_API_VERSION;
  window: typeof ATLAS_SLO.window;
  slos: {
    availability: { target: number; sli: number; meeting: boolean };
    latencyP95Ms: { target: number; sli: number; meeting: boolean; samples: number };
  };
  requests: { total: number; failed5xx: number };
} {
  const availability = currentAvailabilitySli();
  const p95 = percentile(latencies, 95);
  return {
    ok: true,
    service: 'atlas',
    apiVersion: ATLAS_API_VERSION,
    window: ATLAS_SLO.window,
    slos: {
      availability: {
        target: ATLAS_SLO.availabilityTarget,
        sli: availability,
        meeting: availability >= ATLAS_SLO.availabilityTarget || totalRequests === 0,
      },
      latencyP95Ms: {
        target: ATLAS_SLO.p95LatencyMsTarget,
        sli: p95,
        meeting: p95 <= ATLAS_SLO.p95LatencyMsTarget || latencies.length === 0,
        samples: latencies.length,
      },
    },
    requests: { total: totalRequests, failed5xx: failedRequests },
  };
}

export function flagsFromEnv(env?: { ATLAS_DISABLED_FLAGS?: string } | null, stored?: Partial<Record<AtlasFlagKey, boolean>>): AtlasFeatureFlag[] {
  const disabled = (env?.ATLAS_DISABLED_FLAGS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value): value is AtlasFlagKey => Boolean(value));
  const overrides: Partial<Record<AtlasFlagKey, boolean>> = { ...(stored ?? {}) };
  for (const key of disabled) overrides[key] = false;
  return mergeAtlasFlags(overrides);
}

export function isFlagEnabled(flags: AtlasFeatureFlag[], key: AtlasFlagKey): boolean {
  return flags.find((flag) => flag.key === key)?.enabled !== false;
}

export async function loadFlagOverrides(env: StrawmanEnv): Promise<Partial<Record<AtlasFlagKey, boolean>>> {
  if (!env.STRAWMAN_AGENTS) return {};
  try {
    const response = await fetchEdgeDo(env, 'atlas-flags', '/internal/edge/flags');
    if (!response?.ok) return {};
    const body = await response.json() as { flags?: Array<{ key: string; enabled: boolean }> };
    const overrides: Partial<Record<AtlasFlagKey, boolean>> = {};
    for (const row of body.flags ?? []) {
      if (row.key) overrides[row.key as AtlasFlagKey] = Boolean(row.enabled);
    }
    return overrides;
  } catch {
    return {};
  }
}

export function attachAtlasHeaders(
  response: Response,
  request: Request,
  env?: StrawmanEnv | null,
  started = Date.now(),
): Response {
  if (response.status === 101) return response;
  const withEdge = attachEdgeHeaders(response, request, env);
  const headers = new Headers(withEdge.headers);
  const requestId = request.headers.get('x-request-id')?.trim() || newAtlasRequestId();
  headers.set('X-API-Version', ATLAS_API_VERSION);
  headers.set('X-Request-Id', requestId);
  headers.set('X-Atlas', '1');
  const url = new URL(request.url);
  recordHttpObservation({
    method: request.method,
    path: url.pathname,
    status: withEdge.status,
    latencyMs: Math.max(0, Date.now() - started),
  });
  return new Response(withEdge.body, { status: withEdge.status, statusText: withEdge.statusText, headers });
}

export type { CfRequestHints };
export { requestCf, EDGE_SQLITE_TABLES };
