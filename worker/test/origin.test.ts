import { describe, expect, it } from 'vitest';
import {
  BridgeAuthError,
  assertFreshBridgeState,
  consumeBridgeState,
  generateBridgeState,
  isAllowedBridgeOrigin,
  isValidBridgeStateFormat,
  isValidExtensionId,
  STATE_TTL_MS,
} from '../../src/shared/bridge-auth';

describe('bridge origin allowlist', () => {
  it('allows trycloudflare, workers.dev, and local wrangler origins', () => {
    expect(isAllowedBridgeOrigin('https://random-words.trycloudflare.com/waap-bridge')).toBe(true);
    expect(isAllowedBridgeOrigin('https://sui-usdc.brandon.workers.dev/')).toBe(true);
    expect(isAllowedBridgeOrigin('http://localhost:8787/')).toBe(true);
    expect(isAllowedBridgeOrigin('http://127.0.0.1:8787/health')).toBe(true);
  });

  it('rejects random websites that could spoof chrome.runtime messages', () => {
    expect(isAllowedBridgeOrigin('https://evil.example.com')).toBe(false);
    expect(isAllowedBridgeOrigin('https://trycloudflare.com.evil.com')).toBe(false);
    expect(isAllowedBridgeOrigin('https://notworkers.dev')).toBe(false);
    expect(isAllowedBridgeOrigin('chrome-extension://abcdefghijklmnopqrstuvwxyzabcdef/')).toBe(false);
  });

  it('allows a configured extra origin (custom domain)', () => {
    expect(
      isAllowedBridgeOrigin('https://wallet.example.com/waap-bridge', ['https://wallet.example.com']),
    ).toBe(true);
    expect(
      isAllowedBridgeOrigin('https://other.example.com', ['https://wallet.example.com']),
    ).toBe(false);
  });
});

describe('bridge nonce / state', () => {
  it('generates a 32-byte hex nonce', () => {
    const state = generateBridgeState(() => new Uint8Array(32).fill(7));
    expect(isValidBridgeStateFormat(state)).toBe(true);
    expect(state).toHaveLength(64);
  });

  it('accepts a fresh matching state and rejects mismatches, reuse, and expiry', () => {
    const stored = { state: 'ab'.repeat(32), createdAt: Date.now() };
    assertFreshBridgeState(stored.state, stored);
    expect(() => assertFreshBridgeState('cd'.repeat(32), stored)).toThrow(BridgeAuthError);
    expect(() => assertFreshBridgeState(stored.state, null)).toThrow(/No pending/);
    const used = consumeBridgeState(stored);
    expect(() => assertFreshBridgeState(stored.state, used)).toThrow(/already used/);
    expect(() =>
      assertFreshBridgeState(stored.state, { ...stored, createdAt: Date.now() - STATE_TTL_MS - 1 }),
    ).toThrow(/expired/);
  });

  it('validates a Chrome/Brave extension id', () => {
    expect(isValidExtensionId('abcdefghijklmnopabcdefghijklmnop')).toBe(true);
    expect(isValidExtensionId('not-an-id')).toBe(false);
    expect(isValidExtensionId('ABCDEF')).toBe(false);
  });
});
