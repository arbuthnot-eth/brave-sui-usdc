import { afterEach, describe, expect, it } from 'vitest';
import { MIN_USDC_BASE_UNITS } from '../../src/shared/config';
import { SPEND_USDC, generateStrawmanKeypair } from '../../src/shared/strawman';
import {
  DEFAULT_X402_PAY_TO,
  X402_PAYMENT_HEADER,
  X402_PAYMENT_REQUIRED_HEADER,
  X402_PAYMENT_RESPONSE_HEADER,
  buildX402Payment,
  encodeXPayment,
} from '../../src/shared/x402';
import { registerAgent, resetAgentStore } from '../src/agent';
import worker from '../src/index';
import { putX402Budget, resetX402Store, x402Store } from '../src/x402';

const env = {} as Env;
const digestA = '0x' + '11'.repeat(32);
const digestB = '0x' + '22'.repeat(32);

afterEach(() => {
  resetX402Store();
  resetAgentStore();
});

function paymentHeader(overrides: Partial<{ digest: string; amount: bigint; nonce: string; agentCapId: string; expiresAt: number }> = {}) {
  return encodeXPayment(buildX402Payment({
    network: 'sui:testnet',
    digest: overrides.digest ?? digestA,
    amount: overrides.amount ?? MIN_USDC_BASE_UNITS,
    payTo: DEFAULT_X402_PAY_TO,
    nonce: overrides.nonce ?? 'nonce-live-0001',
    expiresAt: overrides.expiresAt ?? Date.now() + 120_000,
    agentCapId: overrides.agentCapId,
  }));
}

describe('worker x402 routes', () => {
  it('returns HTTP 402 Payment Required with an exact Sui USDC challenge', async () => {
    const res = await worker.fetch(new Request('http://localhost:8787/api/x402/resource'), env);
    expect(res.status).toBe(402);
    expect(res.headers.get(X402_PAYMENT_REQUIRED_HEADER)).toBeTruthy();
    const body = await res.json() as { x402Version: number; accepts: Array<{ scheme: string; network: string; extra: { target: string } }> };
    expect(body.x402Version).toBe(1);
    expect(body.accepts[0]?.scheme).toBe('exact');
    expect(body.accepts[0]?.network).toMatch(/^sui:(testnet|mainnet)$/);
    expect(body.accepts[0]?.extra.target).toBe('0x2::balance::send_funds');
  });

  it('settles a paid request and returns X-PAYMENT-RESPONSE', async () => {
    const key = generateStrawmanKeypair();
    await registerAgent({
      secretKey: key.secretKey,
      agentCapId: '0xcap-x402',
      vaultId: '0xvault',
      agentAddress: key.address,
      scopes: SPEND_USDC,
      expiresMs: Date.now() + 60_000,
    }, env);
    const res = await worker.fetch(new Request('http://localhost:8787/api/x402/resource', {
      headers: { [X402_PAYMENT_HEADER]: paymentHeader({ agentCapId: '0xcap-x402' }) },
    }), env);
    expect(res.status).toBe(200);
    expect(res.headers.get(X402_PAYMENT_RESPONSE_HEADER)).toBeTruthy();
    const body = await res.json() as { ok: boolean; result: { gasless: boolean }; payment: { digest: string } };
    expect(body.ok).toBe(true);
    expect(body.result.gasless).toBe(true);
    expect(body.payment.digest).toBe(digestA);
  });

  it('rejects a replayed digest or nonce', async () => {
    const header = paymentHeader({ nonce: 'replay-me', digest: digestA });
    const first = await worker.fetch(new Request('http://localhost:8787/api/x402/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [X402_PAYMENT_HEADER]: header },
      body: '{}',
    }), env);
    expect(first.status).toBe(200);
    const second = await worker.fetch(new Request('http://localhost:8787/api/x402/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [X402_PAYMENT_HEADER]: header },
      body: '{}',
    }), env);
    expect(second.status).toBe(402);
    const body = await second.json() as { error?: string };
    expect(body.error ?? '').toMatch(/already been settled|Payment required/i);
  });

  it('rejects an over-budget AgentCap payment', async () => {
    const key = generateStrawmanKeypair();
    await registerAgent({
      secretKey: key.secretKey,
      agentCapId: '0xcap-poor',
      vaultId: '0xvault',
      agentAddress: key.address,
      scopes: SPEND_USDC,
      expiresMs: Date.now() + 60_000,
    }, env);
    await putX402Budget(x402Store(env), '0xcap-poor', 1_000n, 0n);
    const res = await worker.fetch(new Request('http://localhost:8787/api/x402/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [X402_PAYMENT_HEADER]: paymentHeader({ agentCapId: '0xcap-poor', digest: digestB, nonce: 'poor-agent-0001' }) },
      body: JSON.stringify({ agentCapId: '0xcap-poor' }),
    }), env);
    expect(res.status).toBe(402);
    const body = await res.json() as { error?: string };
    expect((body.error ?? '') + JSON.stringify(body)).toMatch(/allowance|over-budget|exceeds|cap/i);
  });
});
