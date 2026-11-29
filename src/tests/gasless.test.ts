import { describe, expect, it } from 'vitest';
import { USDC_TYPES } from '../shared/config';
import { buildUsdcTransfer, supportsProtocolGasless, txHasBalanceHelper } from '../shared/gasless';
import { parseUsdc } from '../shared/usdc';

describe('gasless USDC PTB', () => {
  const sender = '0x' + '1'.repeat(64);
  const recipient = '0x' + '2'.repeat(64);

  it('marks mainnet as protocol-gasless and testnet as fallback', () => {
    expect(supportsProtocolGasless('mainnet')).toBe(true);
    expect(supportsProtocolGasless('testnet')).toBe(false);
  });

  it('builds a send_funds PTB when the SDK balance helper exists', () => {
    if (!txHasBalanceHelper()) {
      expect(txHasBalanceHelper()).toBe(false);
      return;
    }
    const built = buildUsdcTransfer({
      network: 'mainnet',
      sender,
      recipient,
      amount: parseUsdc('1.00'),
    });
    expect(built.gasless).toBe(true);
    expect(built.target).toBe('0x2::balance::send_funds');
    expect(built.coinType).toBe(USDC_TYPES.mainnet);
  });

  it('rejects amounts below 0.01 USDC', () => {
    expect(() =>
      buildUsdcTransfer({
        network: 'mainnet',
        sender,
        recipient,
        amount: 1n,
      }),
    ).toThrow(/0.01 USDC/);
  });
});
