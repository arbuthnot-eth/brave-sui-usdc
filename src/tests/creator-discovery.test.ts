import { describe, expect, it } from 'vitest';
import {
  discoverCreatorFromHtml,
  isSafeCreatorDiscovery,
  parseAmountList,
  DEFAULT_TIP_AMOUNTS,
} from '../shared/creatorDiscovery';

describe('creator discovery', () => {
  it('parses meta tags and default tip amounts', () => {
    const html = `<html><head><title>Essay</title>
      <meta name="brave-usdc-recipient" content="vitalik.eth">
    </head></html>`;
    const d = discoverCreatorFromHtml(html, { pageUrl: 'https://example.com/post' });
    expect(d?.recipientInput).toBe('vitalik.eth');
    expect(d?.amounts).toEqual([...DEFAULT_TIP_AMOUNTS]);
    expect(d?.source).toBe('meta');
    expect(d?.nameGuard?.status).toBe('valid');
    expect(isSafeCreatorDiscovery(d!)).toBe(true);
  });

  it('honors custom amounts and x402 metadata', () => {
    const html = `<meta name="brave-usdc-recipient" content="alice.sui">
      <meta name="brave-usdc-amounts" content="0.10,0.50,1.00">
      <meta name="x402-payment-required" content='{"accepts":[{"payTo":"alice.sui","maxAmountRequired":"0.10"}]}'>`;
    const d = discoverCreatorFromHtml(html);
    expect(d?.amounts).toEqual(['0.10', '0.50', '1.00']);
    expect(d?.source).toBe('both');
  });

  it('rejects spoofed names', () => {
    const d = discoverCreatorFromHtml('<meta name="brave-usdc-recipient" content="foo..eth">');
    expect(d?.nameGuard?.status).toBe('rejected');
    expect(isSafeCreatorDiscovery(d!)).toBe(false);
  });

  it('falls back when amounts are unusable', () => {
    expect(parseAmountList('nope,0')).toEqual([...DEFAULT_TIP_AMOUNTS]);
  });
});
