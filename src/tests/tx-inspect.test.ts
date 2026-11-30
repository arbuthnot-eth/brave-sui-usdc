import { describe, expect, it } from 'vitest';
import { USDC_TYPES } from '../shared/config';
import { formatUsdcAmount } from '../shared/usdc';
import {
  DEFAULT_MAX_GAS_BUDGET_MIST,
  inspectGaslessUsdcTx,
  SEND_FUNDS_TARGET,
  shortDigest,
  type InspectResult,
} from '../shared/tx-inspect';

function errorCode(result: InspectResult): string | undefined {
  return result.ok ? undefined : result.code;
}

describe('formatUsdcAmount', () => {
  it('matches the native integer-math display', () => {
    expect(formatUsdcAmount(1_000_000n)).toBe('1.00 USDC');
    expect(formatUsdcAmount(12_500n)).toBe('0.0125 USDC');
    expect(formatUsdcAmount(1_010_001n)).toBe('1.010001 USDC');
    expect(formatUsdcAmount(10_000n)).toBe('0.01 USDC');
  });
});

describe('inspectGaslessUsdcTx', () => {
  const sender = '0x1';
  const recipient = '0x2';

  it('matches the Rust FFI Blake2b-256 digest for the 10,000-unit official vector', () => {
    const r = inspectGaslessUsdcTx({
      sender: '0x1',
      recipient: '0x2',
      amountBaseUnits: 10_000,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.preview.digest).toBe(
      '0xbbdcacd3c593d7aab7d3c9f42c4394a2f7b3e5e32a4d3a8dd5dfb2f706b2e145',
    );
  });

  it('builds a canonical mainnet preview whose digest is stable', () => {
    const a = inspectGaslessUsdcTx({
      sender,
      recipient,
      amountBaseUnits: 1_000_000,
      rejectSelfTransfer: true,
    });
    const b = inspectGaslessUsdcTx({
      sender,
      recipient,
      amount: '1.00',
      network: 'mainnet',
    });
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.preview.amount).toBe('1.00 USDC');
    expect(a.preview.summary.startsWith('Send 1.00 USDC')).toBe(true);
    expect(a.preview.target).toBe(SEND_FUNDS_TARGET);
    expect(a.preview.coinType).toBe(USDC_TYPES.mainnet);
    expect(a.preview.networkFee).toBe('$0.00 (Gas Sponsored)');
    expect(a.preview.permission).toContain('no token approvals or object drainage');
    expect(a.preview.digest).toBe(b.preview.digest);
    expect(a.preview.digest).toMatch(/^0x[0-9a-f]{64}$/);
    expect(a.preview.maxGasBudgetMist).toBe(DEFAULT_MAX_GAS_BUDGET_MIST.toString());
    expect(shortDigest(a.preview.digest).includes('…')).toBe(true);
  });

  it('formats 0.0125 USDC and accepts official testnet USDC with a different digest', () => {
    const main = inspectGaslessUsdcTx({ sender, recipient, amountBaseUnits: 12_500 });
    const test = inspectGaslessUsdcTx({
      sender,
      recipient,
      amountBaseUnits: 12_500,
      network: 'testnet',
    });
    expect(main.ok && test.ok).toBe(true);
    if (!main.ok || !test.ok) return;
    expect(main.preview.amount).toBe('0.0125 USDC');
    expect(test.preview.coinType).toBe(USDC_TYPES.testnet);
    expect(test.preview.digest).not.toBe(main.preview.digest);
  });

  it('rejects zero, self-transfer, unknown coin, drain targets, gas cap, and tiny amounts', () => {
    expect(errorCode(inspectGaslessUsdcTx({ sender: '0x0', recipient, amountBaseUnits: 1_000_000 }))).toBe(
      'ZERO_ADDRESS',
    );
    expect(errorCode(inspectGaslessUsdcTx({ sender: '0x1', recipient: '0x1', amountBaseUnits: 1_000_000 }))).toBe(
      'SELF_TRANSFER',
    );
    expect(
      inspectGaslessUsdcTx({
        sender,
        recipient: '0x1',
        amountBaseUnits: 1_000_000,
        rejectSelfTransfer: false,
      }).ok,
    ).toBe(true);
    expect(
      errorCode(inspectGaslessUsdcTx({
        sender,
        recipient,
        amountBaseUnits: 1_000_000,
        coinType: '0xevil::usdc::USDC',
      })),
    ).toBe('UNKNOWN_COIN_TYPE');
    expect(
      errorCode(inspectGaslessUsdcTx({
        sender,
        recipient,
        amountBaseUnits: 1_000_000,
        target: '0x2::coin::approve',
      })),
    ).toBe('INVALID_TARGET');
    expect(
      errorCode(inspectGaslessUsdcTx({
        sender,
        recipient,
        amountBaseUnits: 1_000_000,
        target: '0x2::transfer::public_transfer',
      })),
    ).toBe('INVALID_TARGET');
    expect(
      errorCode(inspectGaslessUsdcTx({
        sender,
        recipient,
        amountBaseUnits: 1_000_000,
        gasBudgetMist: 50_000_001,
        maxGasBudgetMist: 50_000_000,
      })),
    ).toBe('GAS_BUDGET_TOO_HIGH');
    expect(errorCode(inspectGaslessUsdcTx({ sender, recipient, amountBaseUnits: 9_999 }))).toBe(
      'AMOUNT_TOO_SMALL',
    );
  });

  it('rejects spoofed names and address-poisoning lookalikes', () => {
    expect(
      errorCode(inspectGaslessUsdcTx({
        sender,
        recipient: 'vita\u200Blik.eth',
        recipientAddress: '0x2',
        amountBaseUnits: 1_000_000,
      })),
    ).toBe('NAME_REJECTED');
    const known = '0xabcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
    const poison = '0xabcdef01ffffffffffffffffffffffffffffffffffffffffffffffff23456789';
    expect(
      errorCode(inspectGaslessUsdcTx({
        sender,
        recipient: poison,
        amountBaseUnits: 1_000_000,
        knownAddresses: [known],
      })),
    ).toBe('ADDRESS_POISONING');
  });

  it('flags punycode names as a warning without blocking a valid transfer', () => {
    const r = inspectGaslessUsdcTx({
      sender,
      recipient: 'xn--fiqs8s.eth',
      recipientAddress: '0x2',
      amountBaseUnits: 1_000_000,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.preview.nameGuard?.status).toBe('punycode-warning');
  });
});
