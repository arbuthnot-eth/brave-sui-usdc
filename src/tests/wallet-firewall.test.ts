import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FIREWALL_POLICY,
  evaluateWalletFirewall,
  FW_ALLOW,
  FW_BLOCK,
  FW_REASON_DAILY_CAP,
  FW_REASON_FIRST_TIME,
  FW_REASON_INVALID_TARGET,
  FW_REASON_LOOKALIKE,
  FW_REASON_PER_TX_CAP,
  FW_REQUIRE_STEP_UP,
  recordSuccessfulSend,
  defaultStoredFirewall,
  isTrustedRecipient,
} from '../shared/walletFirewall';
import { SEND_FUNDS_TARGET } from '../shared/tx-inspect';

const known = '0xabcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
const poison = '0xabcdef01ffffffffffffffffffffffffffffffffffffffffffffffff23456789';

describe('local wallet firewall', () => {
  it('allows a trusted send_funds transfer within caps', () => {
    const r = evaluateWalletFirewall({
      amountBaseUnits: 1_000_000n,
      target: SEND_FUNDS_TARGET,
      recipient: '0x2',
      policy: { ...DEFAULT_FIREWALL_POLICY, firstTimeRecipient: false, trustedRecipients: ['0x2'] },
    });
    expect(r.decision).toBe('allow');
    expect(r.reasons).toBe(0);
  });

  it('blocks drain targets, lookalikes, and daily caps, and steps up otherwise', () => {
    const drain = evaluateWalletFirewall({
      amountBaseUnits: 1_000_000n,
      target: '0x2::coin::approve',
      recipient: '0x2',
      policy: { ...DEFAULT_FIREWALL_POLICY, firstTimeRecipient: false },
    });
    expect(drain.decision).toBe('block');
    expect(drain.reasons & FW_REASON_INVALID_TARGET).toBeTruthy();

    const lookalike = evaluateWalletFirewall({
      amountBaseUnits: 1_000_000n,
      target: SEND_FUNDS_TARGET,
      recipient: poison,
      policy: { ...DEFAULT_FIREWALL_POLICY, firstTimeRecipient: false, trustedRecipients: [known] },
    });
    expect(lookalike.decision).toBe('block');
    expect(lookalike.reasons & FW_REASON_LOOKALIKE).toBeTruthy();

    const daily = evaluateWalletFirewall({
      amountBaseUnits: 10_000_000n,
      target: SEND_FUNDS_TARGET,
      recipient: '0x2',
      policy: {
        ...DEFAULT_FIREWALL_POLICY,
        firstTimeRecipient: false,
        dailyCapBaseUnits: 15_000_000n,
        dailySpentBaseUnits: 10_000_000n,
      },
    });
    expect(daily.decision).toBe('block');
    expect(daily.reasons & FW_REASON_DAILY_CAP).toBeTruthy();

    const step = evaluateWalletFirewall({
      amountBaseUnits: 60_000_000n,
      target: SEND_FUNDS_TARGET,
      recipient: '0x2',
      policy: { ...DEFAULT_FIREWALL_POLICY, firstTimeRecipient: true },
    });
    expect(step.decision).toBe('require-step-up');
    expect(step.reasons & FW_REASON_FIRST_TIME).toBeTruthy();
    expect(step.reasons & FW_REASON_PER_TX_CAP).toBeTruthy();
  });

  it('records a successful send into the local trusted book', () => {
    const next = recordSuccessfulSend(defaultStoredFirewall(), '0x2', 1_000_000n);
    expect(isTrustedRecipient('0x2', next.trustedRecipients)).toBe(true);
    expect(next.dailySpentBaseUnits).toBe('1000000');
  });

  it('maps severity constants to the native FFI', () => {
    expect(FW_ALLOW).toBe(0);
    expect(FW_REQUIRE_STEP_UP).toBe(1);
    expect(FW_BLOCK).toBe(2);
  });
});
