import { afterEach, describe, expect, it } from 'vitest';
import worker from '../src/index';
import { resetAtlasObservability, sloReport } from '../src/atlas-observability';
import { ATLAS_API_VERSION } from '../../src/shared/atlas';

const env = {} as Env;

afterEach(() => {
  resetAtlasObservability();
});

describe('Atlas versioned API, flags, metrics, and SLOs', () => {
  it('emits X-API-Version and X-Request-Id on every response, honoring inbound trace ids', async () => {
    const res = await worker.fetch(new Request('https://sui-usdc-worker.test/health', {
      headers: { 'x-request-id': 'trace-atlas-17' },
    }), env);
    expect(res.headers.get('X-API-Version')).toBe(ATLAS_API_VERSION);
    expect(res.headers.get('X-Request-Id')).toBe('trace-atlas-17');
    expect(res.headers.get('X-Atlas')).toBe('1');
    expect(res.headers.get('X-Edge-Colo')).toBe('local');
    const body = await res.json() as { name: string; service: string; legacyService: string };
    expect(body).toMatchObject({ name: 'Atlas', service: 'atlas', legacyService: 'sui-usdc-worker' });
  });

  it('keeps legacy /api routes and adds /api/v1 aliases', async () => {
    const flags = await worker.fetch(new Request('https://sui-usdc-worker.test/api/flags'), env);
    const v1 = await worker.fetch(new Request('https://sui-usdc-worker.test/api/v1/flags'), env);
    expect(flags.status).toBe(200);
    expect(v1.status).toBe(200);
    const body = await v1.json() as { flags: Array<{ key: string; rollback: { criteria: string } }> };
    expect(body.flags).toHaveLength(6);
    expect(body.flags.every((flag) => flag.rollback.criteria.length > 0)).toBe(true);

    const healthV1 = await worker.fetch(new Request('https://sui-usdc-worker.test/api/v1/health'), env);
    expect(healthV1.status).toBe(200);
    expect((await healthV1.json() as { service: string }).service).toBe('atlas');
  });

  it('exposes Prometheus /metrics and /api/v1/slo with published targets', async () => {
    await worker.fetch(new Request('https://sui-usdc-worker.test/health'), env);
    const metrics = await worker.fetch(new Request('https://sui-usdc-worker.test/metrics'), env);
    expect(metrics.headers.get('content-type')).toContain('text/plain');
    const text = await metrics.text();
    expect(text).toContain('atlas_http_requests_total');
    expect(text).toContain('atlas_firewall_decisions_total{decision="ALLOW"}');
    expect(text).toContain('atlas_x402_quotes_total');
    expect(text).toContain('atlas_active_leases');
    expect(text).toContain('atlas_slo_availability_target 0.999');
    expect(text).toContain('atlas_slo_p95_latency_ms_target 250');

    const slo = await worker.fetch(new Request('https://sui-usdc-worker.test/api/v1/slo'), env);
    const report = await slo.json() as ReturnType<typeof sloReport>;
    expect(report.ok).toBe(true);
    expect(report.slos.availability.target).toBe(0.999);
    expect(report.slos.latencyP95Ms.target).toBe(250);
    expect(report.slos.availability.meeting).toBe(true);
  });

  it('reports Atlas edge-status capabilities even without live bindings in unit tests', async () => {
    const res = await worker.fetch(new Request('https://sui-usdc-worker.test/api/cf/edge-status'), env);
    const body = await res.json() as {
      name: string;
      service: string;
      sqliteTables: string[];
      alarms: boolean;
      kv: boolean;
      workersAi: boolean;
      googleGemmaModels: Array<{ id: string }>;
    };
    expect(body.name).toBe('Atlas');
    expect(body.service).toBe('atlas');
    expect(body.sqliteTables).toEqual(['leases', 'x402_receipts', 'tank_ledger', 'firewall_audit', 'feature_flags']);
    expect(body.alarms).toBe(true);
    expect(body.kv).toBe(false);
    expect(body.workersAi).toBe(false);
    expect(body.googleGemmaModels.some((model) => model.id === '@cf/google/gemma-4-26b-a4b-it')).toBe(true);
  });
});
