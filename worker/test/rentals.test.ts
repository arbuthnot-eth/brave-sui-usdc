import { afterEach, describe, expect, it } from 'vitest';
import { MIN_USDC_BASE_UNITS } from '../../src/shared/config';
import { buildX402Payment, encodeXPayment, X402_PAYMENT_REQUIRED_HEADER, DEFAULT_X402_PAY_TO } from '../../src/shared/x402';
import worker from '../src/index';
import { resetRentalStore } from '../src/rentals';
import { resetX402Store } from '../src/x402';

const env = {} as Env;

afterEach(() => {
  resetRentalStore();
  resetX402Store();
});

describe('Google Strawman inference quotes and rentals', () => {
  it('quotes local Gemma inference and rejects consumer Google session proxying', async () => {
    const ok = await worker.fetch(new Request('http://localhost:8787/api/inference/quote', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'inference',
        target: 'local-gemma',
        model: 'gemma-3-27b-it',
        engine: 'vllm',
        maxTokens: 2048,
        from: '0x1',
      }),
    }), env);
    expect(ok.status).toBe(200);
    const body = await ok.json() as { ok: boolean; amountBaseUnits: string; autoSign: boolean; digest?: string };
    expect(body.ok).toBe(true);
    expect(body.autoSign).toBe(false);
    expect(BigInt(body.amountBaseUnits)).toBeGreaterThanOrEqual(MIN_USDC_BASE_UNITS);
    expect(body.digest).toMatch(/^0x[0-9a-f]{64}$/);

    const tos = await worker.fetch(new Request('http://localhost:8787/api/inference/quote', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'inference',
        target: 'local-gemma',
        model: 'gemma-3-12b-it',
        googleOneCookie: 'SID=steal',
      }),
    }), env);
    expect(tos.status).toBe(403);
    const rejected = await tos.json() as { ok: boolean; code: string };
    expect(rejected.ok).toBe(false);
    expect(rejected.code).toBe('TOS');
  });

  it('quotes, 402s, then leases a 1h slot with a verifiable receipt', async () => {
    const quoted = await worker.fetch(new Request('http://localhost:8787/api/rentals/quote', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'rental', target: 'local-gemma', model: 'gemma-3-4b-it', duration: '1h', from: '0x1', network: 'testnet' }),
    }), env);
    expect(quoted.status).toBe(200);
    const quote = await quoted.json() as { ok: boolean; amountBaseUnits: string; payTo: string; autoSign: boolean };
    expect(quote.ok).toBe(true);
    expect(quote.autoSign).toBe(false);
    expect(quote.payTo).toBe(DEFAULT_X402_PAY_TO);

    const unpaid = await worker.fetch(new Request('http://localhost:8787/api/rentals/lease', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'rental', target: 'local-gemma', model: 'gemma-3-4b-it', duration: '1h', owner: '0x1', network: 'testnet' }),
    }), env);
    expect(unpaid.status).toBe(402);
    expect(unpaid.headers.get(X402_PAYMENT_REQUIRED_HEADER)).toBeTruthy();

    const header = encodeXPayment(buildX402Payment({
      network: 'sui:testnet',
      digest: '0x' + 'cd'.repeat(32),
      amount: BigInt(quote.amountBaseUnits),
      payTo: quote.payTo,
      nonce: 'strawman-lease-0001',
      expiresAt: Date.now() + 120_000,
    }));
    const paid = await worker.fetch(new Request('http://localhost:8787/api/rentals/lease', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-payment': header },
      body: JSON.stringify({ mode: 'rental', target: 'local-gemma', model: 'gemma-3-4b-it', duration: '1h', owner: '0x1', network: 'testnet' }),
    }), env);
    expect(paid.status).toBe(200);
    const leased = await paid.json() as { ok: boolean; lease: { id: string; status: string; duration: string }; receipt: string; autoSign?: boolean };
    expect(leased.ok).toBe(true);
    expect(leased.lease.status).toBe('active');
    expect(leased.lease.duration).toBe('1h');
    expect(leased.receipt).toMatch(/rental receipt/i);

    const listed = await worker.fetch(new Request(`http://localhost:8787/api/rentals?owner=0x1`), env);
    const list = await listed.json() as { ok: boolean; leases: Array<{ id: string }> };
    expect(list.ok).toBe(true);
    expect(list.leases[0]?.id).toBe(leased.lease.id);
  });

  it('rejects leasing a consumer Google session', async () => {
    const res = await worker.fetch(new Request('http://localhost:8787/api/rentals/lease', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'rental', target: 'local-gemma', consumerSession: 'Gemini Advanced cookie jar' }),
    }), env);
    expect(res.status).toBe(403);
  });
});
