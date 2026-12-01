import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import { payRecipientHtml, samePayRecipient } from '../src/public-pages';

const env = {} as Env;

describe('creator demo, pay links, and WaaP pages', () => {
  it('serves a live creator demo with meta tags and official WaaP hooks', async () => {
    const res = await worker.fetch(new Request('https://sui-usdc-worker.test/demo/creator'), env);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('name="brave-usdc-recipient"');
    expect(html).toContain('vitalik.eth');
    expect(html).toContain('name="brave-usdc-amounts"');
    expect(html).toContain('/bridge.js');
    expect(html).toContain('Sign in with WaaP');
    expect(html).toContain('initWaaP');
  });

  it('renders a 66-char address once and wraps long recipients', () => {
    const addr = '0x0000000000000000000000000000000000000000000000000000000000000002';
    expect(samePayRecipient(addr, addr.toUpperCase())).toBe(true);
    expect(payRecipientHtml(addr, addr)).not.toContain(`<div class="mono">${addr}</div>`);
    expect(payRecipientHtml('vitalik.eth', addr)).toContain(addr);
  });

  it('serves a pay link without inventing a digest, and verifies when from is known', async () => {
    const res = await worker.fetch(
      new Request('https://sui-usdc-worker.test/pay?to=0x0000000000000000000000000000000000000000000000000000000000000002&amount=1.50&memo=Coffee'),
      env,
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('1.50 USDC');
    expect(html).toContain('overflow-wrap:anywhere');
    expect(html).toContain('word-break:break-all');
    expect(html).toContain('Atlas');
    expect(html).not.toContain('<div class="mono">0x0000000000000000000000000000000000000000000000000000000000000002</div>');
    expect(html).toContain('$0.00 Gas Sponsored');
    expect(html).toContain('Computed when the payer is known');
    expect(html).toContain('Sign in with WaaP');
    expect(html).toContain('/bridge.js');

    const verified = await worker.fetch(
      new Request('https://sui-usdc-worker.test/api/pay-links/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          to: '0x0000000000000000000000000000000000000000000000000000000000000002',
          amount: '1.50',
          memo: 'Coffee',
          from: '0x1',
        }),
      }),
      env,
    );
    expect(verified.status).toBe(200);
    const body = await verified.json() as { ok: boolean; digest?: string };
    expect(body.ok).toBe(true);
    expect(body.digest).toMatch(/^0x[0-9a-f]{64}$/);

    const rejected = await worker.fetch(
      new Request('https://sui-usdc-worker.test/api/pay-links/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ to: 'foo..eth', amount: '1.00' }),
      }),
      env,
    );
    expect(rejected.status).toBe(400);
    const bad = await rejected.json() as { ok: boolean; code?: string };
    expect(bad.ok).toBe(false);
    expect(bad.code).toBe('NAME_REJECTED');
  });

  it('serves a friendly open-a-pay-link page when /pay has no payment params', async () => {
    const res = await worker.fetch(new Request('https://sui-usdc-worker.test/pay'), env);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Open a Brave Shield Agents pay link');
    expect(html).toContain('/pay?to=vitalik.eth&amp;amount=0.50');
    expect(html).toContain('/demo/creator');
    expect(html).toContain('/bridge.js');
    expect(html).not.toContain('class="err"');

    const head = await worker.fetch(new Request('https://sui-usdc-worker.test/pay', { method: 'HEAD' }), env);
    expect(head.status).toBe(200);

    const incomplete = await worker.fetch(new Request('https://sui-usdc-worker.test/pay?to=vitalik.eth'), env);
    expect(incomplete.status).toBe(400);
    const bad = await incomplete.text();
    expect(bad).toContain('An amount is required.');
  });

  it('discovers the local /demo/creator page without a self-fetch', async () => {
    const res = await worker.fetch(
      new Request('https://sui-usdc-worker.test/api/creator/discover?url=https://sui-usdc-worker.test/demo/creator'),
      env,
    );
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; discovery?: { recipientInput: string } };
    expect(body.ok).toBe(true);
    expect(body.discovery?.recipientInput).toBe('vitalik.eth');
  });

  it('rejects SSRF discovery of loopback URLs', async () => {
    const res = await worker.fetch(
      new Request('https://sui-usdc-worker.test/api/creator/discover?url=http://127.0.0.1/'),
      env,
    );
    expect(res.status).toBe(400);
    const body = await res.json() as { ok: boolean; code?: string };
    expect(body.ok).toBe(false);
    expect(body.code).toBe('UNSAFE_URL');
  });

  it('advertises the new health flags', async () => {
    const res = await worker.fetch(new Request('https://sui-usdc-worker.test/health'), env);
    const body = await res.json() as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.creatorDiscovery).toBe(true);
    expect(body.payLinks).toBe(true);
    expect(body.walletFirewall).toBe(true);
    expect(body.waapOfficialSdk).toBe(true);
    expect(body.name).toBe('Atlas');
    expect(body.service).toBe('atlas');
    expect(body.legacyService).toBe('sui-usdc-worker');
    expect(body.cloudflareEdge).toBe(true);
  });
});
