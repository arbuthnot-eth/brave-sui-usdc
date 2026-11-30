/**
 * Local-first Brave Wallet Firewall. Mirrors `sui_evaluate_wallet_firewall`
 * in native/sui_core_ffi. No telemetry leaves the device.
 */
import { detectAddressPoisoning } from './name-guard';
import { SEND_FUNDS_TARGET } from './tx-inspect';

export const FW_ALLOW = 0;
export const FW_REQUIRE_STEP_UP = 1;
export const FW_BLOCK = 2;

export const FW_REASON_PER_TX_CAP = 1;
export const FW_REASON_DAILY_CAP = 2;
export const FW_REASON_FIRST_TIME = 4;
export const FW_REASON_LOOKALIKE = 8;
export const FW_REASON_INVALID_TARGET = 16;

export const FLAG_FIRST_TIME_RECIPIENT = 1;

export type FirewallDecision = 'allow' | 'require-step-up' | 'block';

export type FirewallPolicy = {
  perTxCapBaseUnits: bigint;
  dailyCapBaseUnits: bigint;
  dailySpentBaseUnits: bigint;
  firstTimeRecipient: boolean;
  trustedRecipients: string[];
};

export type FirewallEvaluation = {
  decision: FirewallDecision;
  reasons: number;
  labels: string[];
};

export const DEFAULT_FIREWALL_POLICY: FirewallPolicy = {
  perTxCapBaseUnits: 50_000_000n, // 50.00 USDC
  dailyCapBaseUnits: 200_000_000n, // 200.00 USDC
  dailySpentBaseUnits: 0n,
  firstTimeRecipient: true,
  trustedRecipients: [],
};

export function evaluateWalletFirewall(input: {
  amountBaseUnits: bigint;
  target?: string;
  recipient?: string;
  policy: FirewallPolicy;
}): FirewallEvaluation {
  let reasons = 0;
  const target = (input.target ?? '').trim();
  if (target && target !== SEND_FUNDS_TARGET) {
    reasons |= FW_REASON_INVALID_TARGET;
  }
  const recipient = (input.recipient ?? '').trim();
  if (recipient) {
    for (const known of input.policy.trustedRecipients) {
      if (detectAddressPoisoning(recipient, known) === 'high') {
        reasons |= FW_REASON_LOOKALIKE;
        break;
      }
    }
  }
  if (input.policy.dailyCapBaseUnits > 0n
    && input.policy.dailySpentBaseUnits + input.amountBaseUnits > input.policy.dailyCapBaseUnits) {
    reasons |= FW_REASON_DAILY_CAP;
  }
  if (input.policy.firstTimeRecipient) reasons |= FW_REASON_FIRST_TIME;
  if (input.policy.perTxCapBaseUnits > 0n && input.amountBaseUnits > input.policy.perTxCapBaseUnits) {
    reasons |= FW_REASON_PER_TX_CAP;
  }

  const blocked = (reasons & (FW_REASON_INVALID_TARGET | FW_REASON_LOOKALIKE | FW_REASON_DAILY_CAP)) !== 0;
  const stepUp = (reasons & (FW_REASON_FIRST_TIME | FW_REASON_PER_TX_CAP)) !== 0;
  const decision: FirewallDecision = blocked ? 'block' : stepUp ? 'require-step-up' : 'allow';
  return { decision, reasons, labels: reasonLabels(reasons) };
}

export function reasonLabels(reasons: number): string[] {
  const labels: string[] = [];
  if (reasons & FW_REASON_PER_TX_CAP) labels.push('Over per-transaction cap');
  if (reasons & FW_REASON_DAILY_CAP) labels.push('Daily cap exceeded');
  if (reasons & FW_REASON_FIRST_TIME) labels.push('First-time recipient');
  if (reasons & FW_REASON_LOOKALIKE) labels.push('Address-poisoning lookalike');
  if (reasons & FW_REASON_INVALID_TARGET) labels.push('Invalid Move target');
  return labels;
}

export function firewallBadge(evaluation: FirewallEvaluation): { kind: 'verified' | 'warning' | 'danger'; label: string } {
  if (evaluation.decision === 'allow') return { kind: 'verified', label: 'Firewall: Passed' };
  if (evaluation.decision === 'require-step-up') {
    return { kind: 'warning', label: `Step-up required (${evaluation.labels.join(' / ')})` };
  }
  return { kind: 'danger', label: `Blocked (${evaluation.labels.join(' / ')})` };
}

export const FIREWALL_STORAGE_KEY = 'brave-sui-usdc.wallet-firewall.v1';
export const FIREWALL_DAY_KEY = 'brave-sui-usdc.wallet-firewall.day';

export type StoredFirewall = {
  perTxCapUsdc: string;
  dailyCapUsdc: string;
  dailySpentBaseUnits: string;
  dayStamp: string;
  trustedRecipients: string[];
};

export function utcDayStamp(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function policyFromStored(stored: StoredFirewall | null, firstTimeRecipient: boolean): FirewallPolicy {
  const day = utcDayStamp();
  const spent = stored && stored.dayStamp === day ? BigInt(stored.dailySpentBaseUnits || '0') : 0n;
  const perTx = stored?.perTxCapUsdc ? parseUsdcSafe(stored.perTxCapUsdc, DEFAULT_FIREWALL_POLICY.perTxCapBaseUnits) : DEFAULT_FIREWALL_POLICY.perTxCapBaseUnits;
  const daily = stored?.dailyCapUsdc ? parseUsdcSafe(stored.dailyCapUsdc, DEFAULT_FIREWALL_POLICY.dailyCapBaseUnits) : DEFAULT_FIREWALL_POLICY.dailyCapBaseUnits;
  return {
    perTxCapBaseUnits: perTx,
    dailyCapBaseUnits: daily,
    dailySpentBaseUnits: spent,
    firstTimeRecipient,
    trustedRecipients: stored?.trustedRecipients ?? [],
  };
}

function parseUsdcSafe(value: string, fallback: bigint): bigint {
  const t = value.trim();
  if (!/^\d+(\.\d{1,6})?$/.test(t)) return fallback;
  const [w, f = ''] = t.split('.');
  return BigInt(w || '0') * 1_000_000n + BigInt(f.padEnd(6, '0') || '0');
}

export function isTrustedRecipient(address: string, trusted: string[]): boolean {
  const needle = address.trim().toLowerCase();
  return trusted.some((a) => a.trim().toLowerCase() === needle);
}

export function defaultStoredFirewall(): StoredFirewall {
  return {
    perTxCapUsdc: '50.00',
    dailyCapUsdc: '200.00',
    dailySpentBaseUnits: '0',
    dayStamp: utcDayStamp(),
    trustedRecipients: [],
  };
}

export function recordSuccessfulSend(
  stored: StoredFirewall,
  recipient: string,
  amountBaseUnits: bigint,
): StoredFirewall {
  const day = utcDayStamp();
  const spent = stored.dayStamp === day ? BigInt(stored.dailySpentBaseUnits || '0') : 0n;
  const trusted = isTrustedRecipient(recipient, stored.trustedRecipients)
    ? stored.trustedRecipients
    : [...stored.trustedRecipients, recipient];
  return {
    ...stored,
    dayStamp: day,
    dailySpentBaseUnits: String(spent + amountBaseUnits),
    trustedRecipients: trusted,
  };
}

export async function loadStoredFirewall(): Promise<StoredFirewall> {
  const fallback = defaultStoredFirewall();
  try {
    const chromeStorage = (globalThis as { chrome?: { storage?: { local?: { get: (keys: string[]) => Promise<Record<string, unknown>> } } } }).chrome?.storage?.local;
    if (!chromeStorage) return fallback;
    const bag = await chromeStorage.get([FIREWALL_STORAGE_KEY]);
    const stored = bag[FIREWALL_STORAGE_KEY] as StoredFirewall | undefined;
    if (!stored || typeof stored !== 'object') return fallback;
    return { ...fallback, ...stored, dayStamp: stored.dayStamp === utcDayStamp() ? stored.dayStamp : utcDayStamp(), dailySpentBaseUnits: stored.dayStamp === utcDayStamp() ? stored.dailySpentBaseUnits : '0' };
  } catch {
    return fallback;
  }
}

export async function saveStoredFirewall(stored: StoredFirewall): Promise<void> {
  const chromeStorage = (globalThis as { chrome?: { storage?: { local?: { set: (items: Record<string, unknown>) => Promise<void> } } } }).chrome?.storage?.local;
  if (!chromeStorage) return;
  await chromeStorage.set({ [FIREWALL_STORAGE_KEY]: stored });
}
