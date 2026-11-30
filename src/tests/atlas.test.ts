import { describe, expect, it } from 'vitest';
import {
  ATLAS_API_VERSION,
  ATLAS_FEATURE_FLAG_DEFAULTS,
  ATLAS_FLAG_KEYS,
  ATLAS_LEGACY_SERVICE,
  ATLAS_NAME,
  ATLAS_SERVICE,
  ATLAS_SLO,
  formatPrometheusText,
  mergeAtlasFlags,
  newAtlasRequestId,
} from '../shared/atlas';
import {
  catalogWorkersAiGemma,
  DEFAULT_WORKERS_AI_GEMMA,
  isCurrentWorkersAiGemma,
  WORKERS_AI_ENGINE,
} from '../shared/workers-ai-gemma';
import { creatorDiscoveryFromSnapshot, pickActiveHttpTab } from '../shared/creatorDiscovery';

describe('Atlas contract + flags + metrics helpers', () => {
  it('brands the edge plane Atlas while keeping the live script name intact', () => {
    expect(ATLAS_NAME).toBe('Atlas');
    expect(ATLAS_SERVICE).toBe('atlas');
    expect(ATLAS_LEGACY_SERVICE).toBe('sui-usdc-worker');
    expect(ATLAS_API_VERSION).toBe('2026-11-30');
  });

  it('ships six feature flags with kill switches and explicit rollback criteria', () => {
    expect(ATLAS_FLAG_KEYS).toHaveLength(6);
    expect(ATLAS_FEATURE_FLAG_DEFAULTS.map((flag) => flag.key)).toEqual([...ATLAS_FLAG_KEYS]);
    for (const flag of ATLAS_FEATURE_FLAG_DEFAULTS) {
      expect(flag.enabled).toBe(true);
      expect(flag.killSwitch).toBe(true);
      expect(flag.rollback.criteria.length).toBeGreaterThan(20);
      expect(flag.rollback.action.length).toBeGreaterThan(10);
      expect(flag.rollback.availabilityFloor).toBe(ATLAS_SLO.availabilityTarget);
      expect(flag.rollback.p95LatencyMsCeiling).toBe(ATLAS_SLO.p95LatencyMsTarget);
    }
    const rolled = mergeAtlasFlags({ workers_ai_gemma: false, creator_micro_tips: false });
    expect(rolled.find((flag) => flag.key === 'workers_ai_gemma')?.enabled).toBe(false);
    expect(rolled.find((flag) => flag.key === 'brave_pay_links')?.enabled).toBe(true);
  });

  it('formats Prometheus text exposition with SLO targets', () => {
    const text = formatPrometheusText([
      { name: 'atlas_http_requests_total', type: 'counter', help: 'Total HTTP requests handled by Atlas.', labels: { method: 'GET', path: '/health', status: '200' }, value: 3 },
      { name: 'atlas_slo_availability_target', type: 'gauge', help: 'Atlas availability SLO target.', value: 0.999 },
      { name: 'atlas_slo_p95_latency_ms_target', type: 'gauge', help: 'Atlas p95 latency SLO target in milliseconds.', value: 250 },
    ]);
    expect(text).toContain('# TYPE atlas_http_requests_total counter');
    expect(text).toContain('atlas_http_requests_total{method="GET",path="/health",status="200"} 3');
    expect(text).toContain('atlas_slo_availability_target 0.999');
    expect(text).toContain('atlas_slo_p95_latency_ms_target 250');
    expect(newAtlasRequestId().length).toBeGreaterThan(8);
  });

  it('catalogs current Cloudflare Workers AI Google Gemma models only for default routing', () => {
    expect(DEFAULT_WORKERS_AI_GEMMA).toBe('@cf/google/gemma-4-26b-a4b-it');
    expect(isCurrentWorkersAiGemma(DEFAULT_WORKERS_AI_GEMMA)).toBe(true);
    expect(catalogWorkersAiGemma().every((model) => model.status === 'current')).toBe(true);
    expect(WORKERS_AI_ENGINE).toBe('cloudflare-workers-ai');
  });
});


describe('creator discovery on the Atlas /demo/creator page', () => {
  it('extracts vitalik.eth from the demo meta tags', () => {
    const html = `<!doctype html><html><head>
      <title>Creator demo — Atlas Zero-Fee USDC</title>
      <meta name="brave-usdc-recipient" content="vitalik.eth" />
      <meta name="brave-usdc-amounts" content="0.10,0.50,1.00" />
      <meta name="x402-payment-required" content='{"accepts":[{"payTo":"vitalik.eth","maxAmountRequired":"0.10"}]}' />
    </head></html>`;
    const discovered = creatorDiscoveryFromSnapshot({ html, url: 'https://sui-usdc-worker.brandon-arbuthnot.workers.dev/demo/creator', title: 'Creator demo' });
    expect(discovered?.recipientInput).toBe('vitalik.eth');
    expect(discovered?.amounts).toEqual(['0.10', '0.50', '1.00']);
    expect(discovered?.source).toBe('both');
  });

  it('prefers a real http(s) tab over an extension popup window', () => {
    const tab = pickActiveHttpTab([
      { id: 9, url: 'chrome-extension://abc/popup.html' },
      { id: 3, url: 'https://sui-usdc-worker.brandon-arbuthnot.workers.dev/demo/creator' },
    ]);
    expect(tab?.id).toBe(3);
  });
});
