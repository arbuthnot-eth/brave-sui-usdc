import { afterEach, describe, expect, it } from 'vitest';
import { MIN_USDC_BASE_UNITS } from '../../src/shared/config';
import { buildX402Payment, encodeXPayment, X402_PAYMENT_HEADER, X402_PAYMENT_REQUIRED_HEADER, X402_PAYMENT_RESPONSE_HEADER } from '../../src/shared/x402';
import worker from '../src/index';
import { readEarnings, resetModelRouterStore } from '../src/model-router';
import { resetX402Store } from '../src/x402';

const env = {} as Env;
const payout = '0x' + '69'.repeat(32);

afterEach(() => {
  resetModelRouterStore();
  resetX402Store();
});

const registration = {
  id: 'alice-vllm',
  model: 'llama-3.1-8b',
  engine: 'vllm',
  endpointUrl: 'https://models.example.test/v1/chat/completions',
  payoutAddress: payout,
  priceUsdcPer1kTokens: '0.01',
  selfHostedAttestation: true,
  network: 'sui:testnet',
};

async function register(body: Record<string, unknown> = registration) {
  return worker.fetch(new Request('http://localhost:8787/api/providers/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }), env);
}

describe('ToS-compliant x402 model hosting', () => {
  it('rejects consumer subscription domains on registration', async () => {
    const res = await register({ ...registration, id: 'bad-claude', endpointUrl: 'https://claude.ai/chat' });
    expect(res.status).toBe(403);
    const body = await res.json() as { ok: boolean; reason: string; error: string };
    expect(body.reason).toBe('tos');
    expect(body.error).toMatch(/consumer AI subscriptions/i);
  });

  it('lists registered self-hosted models', async () => {
    const created = await register();
    expect(created.status).toBe(201);
    const res = await worker.fetch(new Request('http://localhost:8787/api/v1/models'), env);
    expect(res.status).toBe(200);
    const body = await res.json() as { object: string; data: Array<{ id: string; engine: string; selfHosted?: boolean; payoutAddress?: string }>; byoKey: { mode: string }; workersAi?: { engine: string } };
    expect(body.object).toBe('list');
    expect(body.data.map((row) => row.id)).toContain('@cf/google/gemma-4-26b-a4b-it');
    const hosted = body.data.find((row) => row.id === 'alice-vllm/llama-3.1-8b');
    expect(hosted?.engine).toBe('vllm');
    expect(hosted?.selfHosted).toBe(true);
    expect(hosted?.payoutAddress).toBe(payout);
    expect(body.byoKey.mode).toBe('client-direct');
    expect(body.workersAi?.engine).toBe('cloudflare-workers-ai');
  });

  it('returns 402 then settles a paid chat completion to the host payout address', async () => {
    await register();
    const unpaid = await worker.fetch(new Request('http://localhost:8787/api/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'alice-vllm/llama-3.1-8b', messages: [{ role: 'user', content: 'hello' }], dryRun: true }),
    }), env);
    expect(unpaid.status).toBe(402);
    expect(unpaid.headers.get(X402_PAYMENT_REQUIRED_HEADER)).toBeTruthy();
    const challenge = await unpaid.json() as { accepts: Array<{ scheme: string; payTo: string; maxAmountRequired: string }> };
    expect(challenge.accepts[0]?.scheme).toBe('exact');
    expect(challenge.accepts[0]?.payTo).toBe(payout);
    expect(BigInt(challenge.accepts[0]?.maxAmountRequired ?? '0')).toBeGreaterThanOrEqual(MIN_USDC_BASE_UNITS);

    const quoted = BigInt(challenge.accepts[0]?.maxAmountRequired ?? MIN_USDC_BASE_UNITS.toString());
    const header = encodeXPayment(buildX402Payment({
      network: 'sui:testnet',
      digest: '0x' + 'ab'.repeat(32),
      amount: quoted,
      payTo: payout,
      nonce: 'model-host-pay-0001',
      expiresAt: Date.now() + 120_000,
    }));
    const paid = await worker.fetch(new Request('http://localhost:8787/api/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [X402_PAYMENT_HEADER]: header },
      body: JSON.stringify({ model: 'alice-vllm/llama-3.1-8b', messages: [{ role: 'user', content: 'hello' }], dryRun: true }),
    }), env);
    expect(paid.status).toBe(200);
    expect(paid.headers.get(X402_PAYMENT_RESPONSE_HEADER)).toBeTruthy();
    const completion = await paid.json() as { object: string; choices: Array<{ message: { content: string } }>; earnings: { totalUsdcUnits: string; payments: number } };
    expect(completion.object).toBe('chat.completion');
    expect(completion.choices[0]?.message.content.length).toBeGreaterThan(0);
    expect(completion.earnings.payments).toBe(1);
    expect(BigInt(completion.earnings.totalUsdcUnits)).toBeGreaterThanOrEqual(MIN_USDC_BASE_UNITS);
    const stored = await readEarnings('alice-vllm', env);
    expect(stored.payments).toBe(1);
    expect(stored.lastDigest).toBe('0x' + 'ab'.repeat(32));
  });
});
