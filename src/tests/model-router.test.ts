import { describe, expect, it } from 'vitest';
import { MIN_USDC_BASE_UNITS } from '../shared/config';
import {
  isRejectedConsumerAiHost,
  isSsrfSafeHttpsUrl,
  quoteCompletionUnits,
  validateProviderRegistration,
} from '../shared/model-router';

const base = {
  id: 'alice-vllm',
  model: 'llama-3.1-8b',
  engine: 'vllm',
  endpointUrl: 'https://models.example.test/v1/chat/completions',
  payoutAddress: '0x' + '69'.repeat(32),
  priceUsdcPer1kTokens: '0.01',
  selfHostedAttestation: true as const,
};

describe('open-weights model router ToS guard', () => {
  it('rejects consumer subscription hosts', () => {
    for (const host of ['claude.ai', 'www.claude.ai', 'chatgpt.com', 'chat.openai.com', 'api.openai.com', 'cursor.com', 'www.cursor.com', 'gemini.google.com', 'openrouter.ai']) {
      expect(isRejectedConsumerAiHost(host), host).toBe(true);
    }
    expect(isRejectedConsumerAiHost('models.example.test')).toBe(false);
    const blocked = validateProviderRegistration({ ...base, endpointUrl: 'https://claude.ai/api' });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.reason).toBe('tos');
  });

  it('rejects non-HTTPS and private/loopback endpoints (SSRF-safe)', () => {
    expect(isSsrfSafeHttpsUrl('http://models.example.test').ok).toBe(false);
    expect(isSsrfSafeHttpsUrl('https://127.0.0.1/v1').ok).toBe(false);
    expect(isSsrfSafeHttpsUrl('https://10.0.0.5/v1').ok).toBe(false);
    expect(isSsrfSafeHttpsUrl('https://169.254.169.254/latest/meta-data').ok).toBe(false);
    expect(isSsrfSafeHttpsUrl('https://user:pass@models.example.test/v1').ok).toBe(false);
    expect(isSsrfSafeHttpsUrl(base.endpointUrl).ok).toBe(true);
  });

  it('requires a self-hosted attestation and a known open-weights engine', () => {
    const noAttest = validateProviderRegistration({ ...base, selfHostedAttestation: false });
    expect(noAttest.ok).toBe(false);
    if (!noAttest.ok) expect(noAttest.reason).toBe('attestation');
    const badEngine = validateProviderRegistration({ ...base, engine: 'claude-api' });
    expect(badEngine.ok).toBe(false);
    if (!badEngine.ok) expect(badEngine.reason).toBe('engine');
  });

  it('accepts a valid self-hosted host and never bills below 0.01 USDC', () => {
    const ok = validateProviderRegistration(base);
    expect(ok.ok).toBe(true);
    const units = quoteCompletionUnits({
      priceUsdcPer1kUnits: MIN_USDC_BASE_UNITS,
      minChargeUsdcUnits: MIN_USDC_BASE_UNITS,
      maxTokens: 16,
    });
    expect(units).toBeGreaterThanOrEqual(MIN_USDC_BASE_UNITS);
  });
});
