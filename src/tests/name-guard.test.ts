import { describe, expect, it } from 'vitest';
import {
  detectAddressPoisoning,
  nameGuardBadge,
  validateNameForDisplay,
} from '../shared/name-guard';

describe('validateNameForDisplay', () => {
  it('accepts canonical ENS, SuiNS, and MVR names', () => {
    expect(validateNameForDisplay('vitalik.eth')).toEqual({ status: 'valid', reason: 'none' });
    expect(validateNameForDisplay('alice.sui')).toEqual({ status: 'valid', reason: 'none' });
    expect(validateNameForDisplay('@deepbook/core')).toEqual({ status: 'valid', reason: 'none' });
    expect(validateNameForDisplay('Alice-2.sui')).toEqual({ status: 'valid', reason: 'none' });
  });

  it('rejects empty, whitespace, empty labels, and controls', () => {
    expect(validateNameForDisplay('').reason).toBe('empty');
    expect(validateNameForDisplay(' vitalik.eth').reason).toBe('whitespace');
    expect(validateNameForDisplay('vitalik.eth ').reason).toBe('whitespace');
    expect(validateNameForDisplay('foo..eth').reason).toBe('empty-label');
    expect(validateNameForDisplay('vitalik.').reason).toBe('empty-label');
    expect(validateNameForDisplay('vita\u0001lik.eth').reason).toBe('control-character');
  });

  it('rejects bidi overrides and zero-width characters', () => {
    expect(validateNameForDisplay('vitalik\u202E.eth').reason).toBe('bidi-override');
    expect(validateNameForDisplay('\u202Avitalik.eth').reason).toBe('bidi-override');
    expect(validateNameForDisplay('pay\u2066.eth').reason).toBe('bidi-override');
    expect(validateNameForDisplay('pay\u200E.eth').reason).toBe('bidi-override');
    expect(validateNameForDisplay('vita\u200Blik.eth').reason).toBe('zero-width');
    expect(validateNameForDisplay('\uFEFFvitalik.eth').reason).toBe('zero-width');
  });

  it('rejects unpaired surrogates as invalid encoding', () => {
    expect(validateNameForDisplay('foo\uD800.eth').reason).toBe('invalid-utf8');
  });

  it('flags punycode and never silently trusts it', () => {
    expect(validateNameForDisplay('xn--fiqs8s.eth')).toEqual({
      status: 'punycode-warning',
      reason: 'none',
    });
    expect(nameGuardBadge(validateNameForDisplay('xn--fiqs8s.eth')).kind).toBe('warning');
  });

  it('rejects mixed-script and raw non-ASCII confusables', () => {
    expect(validateNameForDisplay('\u0430lice.eth').reason).toBe('mixed-script');
    expect(validateNameForDisplay('\u0432\u0438\u0442.eth').reason).toBe('non-ascii');
  });
});

describe('detectAddressPoisoning', () => {
  const evmKnown = '0x1234567890abcdef1234567890abcdef12345678';
  const evmPoison = '0x1234567800000000000000000000000012345678';
  const suiKnown = '0xabcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
  const suiPoison = '0xabcdef01ffffffffffffffffffffffffffffffffffffffffffffffff23456789';

  it('flags classic prefix+suffix lookalikes on EVM and Sui addresses', () => {
    expect(detectAddressPoisoning(evmPoison, evmKnown)).toBe('high');
    expect(detectAddressPoisoning(suiPoison, suiKnown)).toBe('high');
  });

  it('returns none for identical, different-length, or unrelated addresses', () => {
    expect(detectAddressPoisoning(evmKnown, evmKnown)).toBe('none');
    expect(detectAddressPoisoning(suiKnown.slice(2), suiKnown)).toBe('none');
    expect(detectAddressPoisoning(evmKnown, suiKnown)).toBe('none');
    expect(detectAddressPoisoning('not-an-address', evmKnown)).toBe('none');
  });
});
