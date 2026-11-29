import { describe, expect, it } from 'vitest';
import { MIN_USDC_BASE_UNITS, USDC_TYPES } from '../shared/config';
import {
  checkRecipientAllowed,
  formatUsdc,
  formatUsdcFixed,
  isZeroAddress,
  looksLikeSuins,
  normalizeSuiAddress,
  parseDenyListPayload,
  parseUsdc,
  UsdcValidationError,
  validateSendAmount,
} from '../shared/usdc';

describe('USDC amounts', () => {
  it('parses whole and fractional amounts into 6-decimal units', () => {
    expect(parseUsdc('1')).toBe(1_000_000n);
    expect(parseUsdc('0.01')).toBe(MIN_USDC_BASE_UNITS);
    expect(parseUsdc('12.345678')).toBe(12_345_678n);
  });

  it('rejects invalid amounts and too many decimals', () => {
    expect(() => parseUsdc('')).toThrow(UsdcValidationError);
    expect(() => parseUsdc('1.2345678')).toThrow(/6 decimal/);
    expect(() => parseUsdc('abc')).toThrow(UsdcValidationError);
  });

  it('formats and enforces the 0.01 USDC minimum', () => {
    expect(formatUsdc(MIN_USDC_BASE_UNITS)).toBe('0.01');
    expect(formatUsdcFixed(1_250_000n)).toBe('1.25');
    expect(() => validateSendAmount(9_999n, 1_000_000n)).toThrow(/0.01 USDC/);
    expect(() => validateSendAmount(20_000n, 10_000n)).toThrow(/exceeds/);
    validateSendAmount(10_000n, 10_000n);
  });
});

describe('addresses and deny list', () => {
  const sender = '0x' + '1'.repeat(64);
  const recipient = '0x' + '2'.repeat(64);

  it('normalizes short Sui addresses and rejects the zero address', () => {
    expect(normalizeSuiAddress('0x2')).toBe('0x' + '0'.repeat(63) + '2');
    expect(isZeroAddress('0x0')).toBe(true);
    expect(() => checkRecipientAllowed({ recipient: '0x0', sender })).toThrow(/zero address/);
  });

  it('rejects self-sends and deny-listed recipients', () => {
    expect(() => checkRecipientAllowed({ recipient: sender, sender })).toThrow(/your own address/);
    expect(() =>
      checkRecipientAllowed({
        recipient,
        sender,
        denyList: { addresses: new Set([recipient]), source: 'remote' },
      }),
    ).toThrow(/deny list/);
    expect(checkRecipientAllowed({ recipient, sender })).toBe(recipient);
  });

  it('parses Circle deny-list payloads and recognizes SuiNS names', () => {
    expect(parseDenyListPayload({ addresses: [recipient] })).toEqual([recipient]);
    expect(looksLikeSuins('alice.sui')).toBe(true);
    expect(looksLikeSuins('Alice.SUI')).toBe(true);
    expect(looksLikeSuins('0xabc')).toBe(false);
  });

  it('uses the canonical Circle USDC coin types', () => {
    expect(USDC_TYPES.mainnet).toContain('::usdc::USDC');
    expect(USDC_TYPES.mainnet.startsWith('0xdba34672')).toBe(true);
    expect(USDC_TYPES.testnet.startsWith('0xa1ec7fc0')).toBe(true);
  });
});
