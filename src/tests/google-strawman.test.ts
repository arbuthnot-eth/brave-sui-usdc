import { describe, expect, it } from 'vitest';
import { MIN_USDC_BASE_UNITS } from '../shared/config';
import {
  quoteGoogleStrawman,
  rejectConsumerGoogleProxy,
  RENTAL_PRICE_USDC,
  catalogGoogleStrawman,
} from '../shared/google-strawman';
import { DEFAULT_X402_PAY_TO } from '../shared/x402';
import { inspectGaslessUsdcTx } from '../shared/tx-inspect';

const from = '0x1';
const payTo = DEFAULT_X402_PAY_TO;

describe('Google Strawman ToS + quotes', () => {
  it('rejects consumer Google One / Gemini Advanced sessions and hosts', () => {
    const cookie = rejectConsumerGoogleProxy({ googleOneCookie: 'SID=abc; __Secure-1PSID=xyz' });
    expect(cookie.ok).toBe(false);
    if (!cookie.ok) expect(cookie.code).toBe('TOS');

    const session = quoteGoogleStrawman({
      mode: 'inference',
      target: 'local-gemma',
      model: 'gemma-3-12b-it',
      consumerSession: 'gemini-advanced web session',
    });
    expect(session.ok).toBe(false);
    if (!session.ok) expect(session.code).toBe('TOS');

    const host = quoteGoogleStrawman({
      mode: 'inference',
      target: 'local-gemma',
      endpointUrl: 'https://gemini.google.com/app',
      model: 'gemma-3-12b-it',
    });
    expect(host.ok).toBe(false);
    if (!host.ok) expect(host.code).toBe('TOS');
  });

  it('quotes a local Gemma inference with a digest only once the payer is known', () => {
    const pending = quoteGoogleStrawman({
      mode: 'inference',
      target: 'local-gemma',
      model: 'gemma-3-12b-it',
      engine: 'ollama',
      maxTokens: 1024,
      payTo,
    });
    expect(pending.ok).toBe(true);
    if (!pending.ok) return;
    expect(pending.billable).toBe(true);
    expect(pending.autoSign).toBe(false);
    expect(BigInt(pending.amountBaseUnits)).toBeGreaterThanOrEqual(MIN_USDC_BASE_UNITS);
    expect(pending.digest).toBeUndefined();

    const ready = quoteGoogleStrawman({
      mode: 'inference',
      target: 'local-gemma',
      model: 'gemma-3-12b-it',
      engine: 'ollama',
      maxTokens: 1024,
      from,
      payTo,
      knownAddresses: [from],
    });
    expect(ready.ok).toBe(true);
    if (!ready.ok) return;
    const inspected = inspectGaslessUsdcTx({ sender: from, recipient: payTo, amount: ready.amountUsdc });
    expect(inspected.ok).toBe(true);
    if (inspected.ok) expect(ready.digest).toBe(inspected.preview.digest);
  });

  it('quotes 15m / 1h / 4h local compute leases at fixed USDC prices', () => {
    for (const duration of ['15m', '1h', '4h'] as const) {
      const quote = quoteGoogleStrawman({
        mode: 'rental',
        target: 'local-gemma',
        model: 'gemma-3-4b-it',
        duration,
        from,
        payTo,
        knownAddresses: [from],
      });
      expect(quote.ok).toBe(true);
      if (!quote.ok) continue;
      expect(quote.amountUsdc).toBe(RENTAL_PRICE_USDC[duration]);
      expect(quote.autoSign).toBe(false);
      expect(quote.digest).toMatch(/^0x[0-9a-f]{64}$/);
    }
  });

  it('does not charge a Worker resale fee for BYO official Gemini inference', () => {
    const quote = quoteGoogleStrawman({
      mode: 'inference',
      target: 'byo-gemini',
      model: 'gemini-2.5-flash',
    });
    expect(quote.ok).toBe(true);
    if (!quote.ok) return;
    expect(quote.billable).toBe(false);
    expect(quote.payTo).toBeNull();
    expect(quote.amountBaseUnits).toBe('0');
    expect(quote.note).toMatch(/never stores/i);
  });

  it('lists the Gemma catalog for interviewers and MCP clients', () => {
    const catalog = catalogGoogleStrawman();
    const models = catalog.map((row) => row.model);
    expect(models.slice(0, 4)).toEqual([
      'gemma-3-27b-it',
      'gemma-3-12b-it',
      'gemma-3-4b-it',
      'gemma-2-27b-it',
    ]);
    expect(models).toContain('@cf/google/gemma-4-26b-a4b-it');
    expect(models).toContain('@cf/aisingapore/gemma-sea-lion-v4-27b-it');
  });


  it('quotes Cloudflare Workers AI Google Gemma on the Atlas edge plane', () => {
    const quote = quoteGoogleStrawman({
      mode: 'inference',
      target: 'cloudflare-workers-ai',
      model: '@cf/google/gemma-4-26b-a4b-it',
      engine: 'cloudflare-workers-ai',
      maxTokens: 1024,
      payTo,
    });
    expect(quote.ok).toBe(true);
    if (!quote.ok) return;
    expect(quote.billable).toBe(true);
    expect(quote.engine).toBe('cloudflare-workers-ai');
    expect(quote.autoSign).toBe(false);
  });
});
