import { describe, expect, it } from 'vitest';
import { assertSafeHttpsUrl, assertSafeRedirect, isPrivateOrLocalHost, UnsafeUrlError } from '../shared/safe-https';

describe('SSRF-safe HTTPS checks', () => {
  it('allows public HTTPS URLs', () => {
    const url = assertSafeHttpsUrl('https://sui-usdc-worker.brandon-arbuthnot.workers.dev/demo/creator');
    expect(url.hostname).toBe('sui-usdc-worker.brandon-arbuthnot.workers.dev');
  });

  it('rejects http, localhost, loopback, and private hosts', () => {
    expect(() => assertSafeHttpsUrl('http://127.0.0.1/')).toThrow(UnsafeUrlError);
    expect(() => assertSafeHttpsUrl('https://127.0.0.1/')).toThrow(UnsafeUrlError);
    expect(() => assertSafeHttpsUrl('https://localhost/secret')).toThrow(UnsafeUrlError);
    expect(() => assertSafeHttpsUrl('https://10.0.0.1/')).toThrow(UnsafeUrlError);
    expect(() => assertSafeHttpsUrl('https://192.168.1.1/')).toThrow(UnsafeUrlError);
    expect(() => assertSafeHttpsUrl('https://169.254.169.254/latest/meta-data')).toThrow(UnsafeUrlError);
    expect(() => assertSafeHttpsUrl('https://[::1]/')).toThrow(UnsafeUrlError);
    expect(isPrivateOrLocalHost('metadata.internal')).toBe(true);
  });

  it('does not follow redirects onto private hosts', () => {
    const from = new URL('https://example.com/a');
    expect(() => assertSafeRedirect('https://127.0.0.1/steal', from)).toThrow(UnsafeUrlError);
    expect(assertSafeRedirect('https://example.com/b', from).pathname).toBe('/b');
  });
});
