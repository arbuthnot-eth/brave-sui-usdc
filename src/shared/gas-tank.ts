/**
 * Personal Gas & IKA Tank — monthly USDC budget policy for Sui gas and
 * Ika presigns, shared by every linked .sui / .eth alias and strawman agent.
 *
 * The user approves one revocable `sui::allowance` USDC cap. No seed or
 * private key is stored or transmitted.
 */
import { Transaction } from '@mysten/sui/transactions';
import { USDC_DECIMALS } from './config';
import { buildIssueUsdcAllowance, buildRevokeUsdcAllowance, inspectMoveCalls } from './vault';

export const DEFAULT_IKA_BPS = 7000;
export const DEFAULT_SUI_BPS = 3000;
export const BPS_DENOMINATOR = 10_000;
export const DEFAULT_PRESIGN_TARGET = 8;
export const DEFAULT_AUTO_TOPUP_THRESHOLD_USDC = 5_000_000n;
export const MONTH_MS = 30 * 24 * 60 * 60 * 1000;
export const USDC_UNITS = 10n ** BigInt(USDC_DECIMALS);

export type TankAliasKind = 'sui' | 'ens' | 'suins' | 'agent';
export type TankDebitKind = 'sui-gas' | 'ika-presign';
export type SwapVenue = 'cetus' | '7k' | 'deepbook' | 'fallback';

export interface TankLinkedAlias {
  kind: TankAliasKind;
  id: string;
  label?: string;
  spendCapUsdcUnits: string;
  spentUsdcUnits: string;
}

export interface GasIkaTank {
  version: 1;
  ownerSuiAddress: string;
  monthlyBudgetUsdcUnits: string;
  suiBps: number;
  ikaBps: number;
  suiBalanceMist: string;
  ikaBalanceUnits: string;
  presignTarget: number;
  presignsAvailable: number;
  autoTopUpThresholdUsdcUnits: string;
  monthStartedAt: number;
  spentThisMonthUsdcUnits: string;
  aliases: TankLinkedAlias[];
  updatedAt: number;
}

export type PublicGasIkaTank = GasIkaTank & {
  remainingUsdcUnits: string;
  needsTopUp: boolean;
};

export interface GasTankConfigInput {
  ownerSuiAddress: string;
  monthlyBudgetUsdcUnits: string | bigint;
  suiBps?: number;
  ikaBps?: number;
  presignTarget?: number;
  autoTopUpThresholdUsdcUnits?: string | bigint;
  aliases?: Array<Partial<TankLinkedAlias> & { kind: TankAliasKind; id: string }>;
}

export interface SwapQuoteLeg {
  venue: SwapVenue;
  asset: 'SUI' | 'IKA';
  amountInUsdcUnits: string;
  amountOut: string;
  feeBps?: number;
  priceImpactBps?: number;
}

export interface QuoteRates {
  suiMistPerUsdc: bigint;
  ikaUnitsPerUsdc: bigint;
}

/** Conservative fallback mid-market: 1 USDC ≈ 1 SUI (1e9 MIST) and 10 IKA (9 dp). */
export const FALLBACK_QUOTE_RATES: QuoteRates = {
  suiMistPerUsdc: 1_000_000_000n,
  ikaUnitsPerUsdc: 10_000_000_000n,
};

export interface TankTopUpQuote {
  venue: SwapVenue;
  usdcInUnits: string;
  suiOutMist: string;
  ikaOutUnits: string;
  suiBps: number;
  ikaBps: number;
  legs: SwapQuoteLeg[];
  rates: { suiMistPerUsdc: string; ikaUnitsPerUsdc: string };
  expiresAt: number;
}

export type VenueQuoteFn = (
  usdcUnits: bigint,
  asset: 'SUI' | 'IKA',
) => Promise<{ amountOut: bigint; venue: SwapVenue; feeBps?: number; priceImpactBps?: number } | null>;

export function normalizeSuiAddress(address: string): string {
  const hex = address.trim().toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{1,64}$/.test(hex)) {
    throw new Error('Owner must be a Sui address.');
  }
  return '0x' + hex.padStart(64, '0');
}

export function parseUnits(value: string | bigint, label = 'amount'): bigint {
  const n = typeof value === 'bigint' ? value : BigInt(String(value).trim() || '0');
  if (n < 0n) throw new Error(`${label} cannot be negative.`);
  return n;
}

export function defaultSplit(suiBps?: number, ikaBps?: number): { suiBps: number; ikaBps: number } {
  const sui = suiBps ?? DEFAULT_SUI_BPS;
  const ika = ikaBps ?? DEFAULT_IKA_BPS;
  if (!Number.isInteger(sui) || !Number.isInteger(ika) || sui < 0 || ika < 0) {
    throw new Error('Split ratios must be non-negative integers in basis points.');
  }
  if (sui + ika !== BPS_DENOMINATOR) {
    throw new Error(`Split must sum to ${BPS_DENOMINATOR} bps (got ${sui + ika}).`);
  }
  return { suiBps: sui, ikaBps: ika };
}

export function splitBudget(usdcUnits: bigint, suiBps: number, ikaBps: number): { suiShare: bigint; ikaShare: bigint } {
  const split = defaultSplit(suiBps, ikaBps);
  const suiShare = (usdcUnits * BigInt(split.suiBps)) / BigInt(BPS_DENOMINATOR);
  return { suiShare, ikaShare: usdcUnits - suiShare };
}

export function quoteUsdcTopUp(
  usdcUnits: bigint,
  split: { suiBps: number; ikaBps: number },
  rates: QuoteRates = FALLBACK_QUOTE_RATES,
  venue: SwapVenue = 'fallback',
): TankTopUpQuote {
  if (usdcUnits < 0n) throw new Error('Top-up amount cannot be negative.');
  const { suiBps, ikaBps } = defaultSplit(split.suiBps, split.ikaBps);
  const { suiShare, ikaShare } = splitBudget(usdcUnits, suiBps, ikaBps);
  const suiOut = (suiShare * rates.suiMistPerUsdc) / USDC_UNITS;
  const ikaOut = (ikaShare * rates.ikaUnitsPerUsdc) / USDC_UNITS;
  return {
    venue,
    usdcInUnits: usdcUnits.toString(),
    suiOutMist: suiOut.toString(),
    ikaOutUnits: ikaOut.toString(),
    suiBps,
    ikaBps,
    rates: {
      suiMistPerUsdc: rates.suiMistPerUsdc.toString(),
      ikaUnitsPerUsdc: rates.ikaUnitsPerUsdc.toString(),
    },
    legs: [
      { venue, asset: 'SUI', amountInUsdcUnits: suiShare.toString(), amountOut: suiOut.toString() },
      { venue, asset: 'IKA', amountInUsdcUnits: ikaShare.toString(), amountOut: ikaOut.toString() },
    ],
    expiresAt: Date.now() + 60_000,
  };
}

export async function quoteUsdcTopUpWithVenues(
  usdcUnits: bigint,
  split: { suiBps: number; ikaBps: number },
  opts?: { rates?: QuoteRates; venues?: VenueQuoteFn[] },
): Promise<TankTopUpQuote> {
  const { suiBps, ikaBps } = defaultSplit(split.suiBps, split.ikaBps);
  const { suiShare, ikaShare } = splitBudget(usdcUnits, suiBps, ikaBps);
  for (const fn of opts?.venues ?? []) {
    try {
      const suiLeg = await fn(suiShare, 'SUI');
      const ikaLeg = await fn(ikaShare, 'IKA');
      if (suiLeg && ikaLeg) {
        return {
          venue: suiLeg.venue,
          usdcInUnits: usdcUnits.toString(),
          suiOutMist: suiLeg.amountOut.toString(),
          ikaOutUnits: ikaLeg.amountOut.toString(),
          suiBps,
          ikaBps,
          rates: {
            suiMistPerUsdc: (opts?.rates ?? FALLBACK_QUOTE_RATES).suiMistPerUsdc.toString(),
            ikaUnitsPerUsdc: (opts?.rates ?? FALLBACK_QUOTE_RATES).ikaUnitsPerUsdc.toString(),
          },
          legs: [
            { venue: suiLeg.venue, asset: 'SUI', amountInUsdcUnits: suiShare.toString(), amountOut: suiLeg.amountOut.toString(), feeBps: suiLeg.feeBps, priceImpactBps: suiLeg.priceImpactBps },
            { venue: ikaLeg.venue, asset: 'IKA', amountInUsdcUnits: ikaShare.toString(), amountOut: ikaLeg.amountOut.toString(), feeBps: ikaLeg.feeBps, priceImpactBps: ikaLeg.priceImpactBps },
          ],
          expiresAt: Date.now() + 60_000,
        };
      }
    } catch {
      /* try the next venue, then fall back */
    }
  }
  return quoteUsdcTopUp(usdcUnits, { suiBps, ikaBps }, opts?.rates ?? FALLBACK_QUOTE_RATES, 'fallback');
}

export function normalizeAlias(alias: Partial<TankLinkedAlias> & { kind: TankAliasKind; id: string }): TankLinkedAlias {
  const kind = alias.kind;
  if (kind !== 'sui' && kind !== 'ens' && kind !== 'suins' && kind !== 'agent') {
    throw new Error('Alias kind must be sui, ens, suins, or agent.');
  }
  const id = kind === 'sui' ? normalizeSuiAddress(alias.id) : alias.id.trim();
  if (!id) throw new Error('Alias id is required.');
  return {
    kind,
    id,
    label: alias.label?.trim() || undefined,
    spendCapUsdcUnits: parseUnits(alias.spendCapUsdcUnits ?? '0', 'spend cap').toString(),
    spentUsdcUnits: parseUnits(alias.spentUsdcUnits ?? '0', 'spent').toString(),
  };
}

export function createGasIkaTank(input: GasTankConfigInput, now = Date.now(), existing?: GasIkaTank): GasIkaTank {
  const owner = normalizeSuiAddress(input.ownerSuiAddress);
  const { suiBps, ikaBps } = defaultSplit(input.suiBps, input.ikaBps);
  const budget = parseUnits(input.monthlyBudgetUsdcUnits, 'monthly budget');
  const threshold = parseUnits(
    input.autoTopUpThresholdUsdcUnits ?? existing?.autoTopUpThresholdUsdcUnits ?? DEFAULT_AUTO_TOPUP_THRESHOLD_USDC,
    'auto-top-up threshold',
  );
  const presignTarget = input.presignTarget ?? existing?.presignTarget ?? DEFAULT_PRESIGN_TARGET;
  if (!Number.isInteger(presignTarget) || presignTarget < 0 || presignTarget > 1_000) {
    throw new Error('presignTarget must be an integer between 0 and 1000.');
  }
  return {
    version: 1,
    ownerSuiAddress: owner,
    monthlyBudgetUsdcUnits: budget.toString(),
    suiBps,
    ikaBps,
    suiBalanceMist: existing?.suiBalanceMist ?? '0',
    ikaBalanceUnits: existing?.ikaBalanceUnits ?? '0',
    presignTarget,
    presignsAvailable: existing?.presignsAvailable ?? 0,
    autoTopUpThresholdUsdcUnits: threshold.toString(),
    monthStartedAt: existing?.monthStartedAt ?? now,
    spentThisMonthUsdcUnits: existing?.spentThisMonthUsdcUnits ?? '0',
    aliases: (input.aliases ?? existing?.aliases ?? []).map((alias) => normalizeAlias(alias)),
    updatedAt: now,
  };
}

export function cloneTank(tank: GasIkaTank): GasIkaTank {
  return {
    ...tank,
    aliases: tank.aliases.map((alias) => ({ ...alias })),
  };
}

export function rolloverMonth(tank: GasIkaTank, now = Date.now()): GasIkaTank {
  const next = cloneTank(tank);
  if (now - next.monthStartedAt < MONTH_MS) return next;
  next.monthStartedAt = now;
  next.spentThisMonthUsdcUnits = '0';
  next.aliases = next.aliases.map((alias) => ({ ...alias, spentUsdcUnits: '0' }));
  next.updatedAt = now;
  return next;
}

export function remainingMonthlyBudget(tank: GasIkaTank): bigint {
  const budget = parseUnits(tank.monthlyBudgetUsdcUnits);
  const spent = parseUnits(tank.spentThisMonthUsdcUnits);
  return budget > spent ? budget - spent : 0n;
}

export function needsTopUp(tank: GasIkaTank): boolean {
  const threshold = parseUnits(tank.autoTopUpThresholdUsdcUnits);
  if (remainingMonthlyBudget(tank) <= threshold) return true;
  if (parseUnits(tank.suiBalanceMist) === 0n || parseUnits(tank.ikaBalanceUnits) === 0n) return true;
  if (tank.presignsAvailable < Math.max(1, Math.floor(tank.presignTarget / 4))) return true;
  return false;
}

export function findAlias(tank: GasIkaTank, spender: string): TankLinkedAlias | undefined {
  const raw = spender.trim();
  const lower = raw.toLowerCase();
  let suiNorm: string | undefined;
  try {
    suiNorm = normalizeSuiAddress(raw);
  } catch {
    suiNorm = undefined;
  }
  return tank.aliases.find((alias) => {
    if (alias.id === raw || alias.id.toLowerCase() === lower) return true;
    return Boolean(suiNorm && alias.kind === 'sui' && alias.id === suiNorm);
  });
}

export function isTankSpender(tank: GasIkaTank, spender: string): boolean {
  try {
    if (normalizeSuiAddress(spender) === tank.ownerSuiAddress) return true;
  } catch {
    /* not a Sui address — may still be an ENS name or AgentCap id */
  }
  return Boolean(findAlias(tank, spender));
}

export function estimateUsdcCost(kind: TankDebitKind, amount: bigint, rates: QuoteRates = FALLBACK_QUOTE_RATES): bigint {
  if (kind === 'sui-gas') {
    return rates.suiMistPerUsdc === 0n ? 0n : (amount * USDC_UNITS) / rates.suiMistPerUsdc;
  }
  return rates.ikaUnitsPerUsdc === 0n ? 0n : (amount * USDC_UNITS) / rates.ikaUnitsPerUsdc;
}

export interface TankDebitRequest {
  spender: string;
  kind: TankDebitKind;
  amount: bigint;
  usdcCostUnits?: bigint;
}

export function debitTank(tank: GasIkaTank, req: TankDebitRequest, now = Date.now()): GasIkaTank {
  const current = rolloverMonth(tank, now);
  if (!isTankSpender(current, req.spender)) {
    throw new Error('Spender is not the tank owner or a linked alias/agent.');
  }
  if (req.amount <= 0n) throw new Error('Debit amount must be positive.');
  const usdcCost = req.usdcCostUnits ?? estimateUsdcCost(req.kind, req.amount);
  if (usdcCost > remainingMonthlyBudget(current)) {
    throw new Error('Monthly Gas & IKA Tank budget exceeded.');
  }
  const alias = findAlias(current, req.spender);
  if (alias) {
    const cap = parseUnits(alias.spendCapUsdcUnits);
    const spent = parseUnits(alias.spentUsdcUnits);
    if (cap > 0n && spent + usdcCost > cap) {
      throw new Error('Per-alias Gas & IKA Tank spend cap exceeded.');
    }
  }
  if (req.kind === 'sui-gas') {
    const bal = parseUnits(current.suiBalanceMist);
    if (req.amount > bal) throw new Error('Insufficient tank SUI balance.');
    current.suiBalanceMist = (bal - req.amount).toString();
  } else {
    const bal = parseUnits(current.ikaBalanceUnits);
    if (req.amount > bal) throw new Error('Insufficient tank IKA balance.');
    current.ikaBalanceUnits = (bal - req.amount).toString();
    current.presignsAvailable = Math.max(0, current.presignsAvailable - 1);
  }
  current.spentThisMonthUsdcUnits = (parseUnits(current.spentThisMonthUsdcUnits) + usdcCost).toString();
  if (alias) {
    current.aliases = current.aliases.map((item) =>
      item.id === alias.id && item.kind === alias.kind
        ? { ...item, spentUsdcUnits: (parseUnits(item.spentUsdcUnits) + usdcCost).toString() }
        : item,
    );
  }
  current.updatedAt = now;
  return current;
}

export function creditTopUp(tank: GasIkaTank, quote: TankTopUpQuote, now = Date.now()): GasIkaTank {
  const current = rolloverMonth(tank, now);
  current.suiBalanceMist = (parseUnits(current.suiBalanceMist) + parseUnits(quote.suiOutMist)).toString();
  current.ikaBalanceUnits = (parseUnits(current.ikaBalanceUnits) + parseUnits(quote.ikaOutUnits)).toString();
  current.presignsAvailable = current.presignTarget;
  current.updatedAt = now;
  return current;
}

export function linkAliasToTank(
  tank: GasIkaTank,
  alias: Partial<TankLinkedAlias> & { kind: TankAliasKind; id: string },
  now = Date.now(),
): GasIkaTank {
  const next = normalizeAlias(alias);
  const rest = tank.aliases.filter((item) => !(item.kind === next.kind && item.id === next.id));
  return { ...tank, aliases: [...rest, next], updatedAt: now };
}

export function buildGasTankAllowanceTx(input: {
  network: 'mainnet' | 'testnet';
  spender: string;
  monthlyBudgetUsdcUnits: bigint | string;
  nowMs?: number;
}): Transaction {
  const cap = parseUnits(input.monthlyBudgetUsdcUnits, 'monthly budget');
  const now = input.nowMs ?? Date.now();
  return buildIssueUsdcAllowance({
    network: input.network,
    spender: input.spender,
    lifetimeCapUnits: cap,
    expirationMs: now + MONTH_MS,
    name: 'Personal Gas & IKA Tank',
  });
}

export function buildRevokeGasTankAllowanceTx(input: {
  network: 'mainnet' | 'testnet';
  allowanceCapId: string;
  allowanceId: string;
}): Transaction {
  return buildRevokeUsdcAllowance({
    network: input.network,
    allowanceCapId: input.allowanceCapId,
    allowanceId: input.allowanceId,
  });
}

export { inspectMoveCalls };


/** Charge only the monthly / per-alias USDC quota (no SUI or IKA drawdown). Used for swarm read/value tasks. */
export function chargeMonthlyQuota(tank: GasIkaTank, spender: string, usdcCost: bigint, now = Date.now()): GasIkaTank {
  const current = rolloverMonth(tank, now);
  if (!isTankSpender(current, spender)) {
    throw new Error('Spender is not the tank owner or a linked alias/agent.');
  }
  if (usdcCost <= 0n) throw new Error('Quota charge must be positive.');
  if (usdcCost > remainingMonthlyBudget(current)) {
    throw new Error('Monthly Gas & IKA Tank budget exceeded.');
  }
  const alias = findAlias(current, spender);
  if (alias) {
    const cap = parseUnits(alias.spendCapUsdcUnits);
    const spent = parseUnits(alias.spentUsdcUnits);
    if (cap > 0n && spent + usdcCost > cap) {
      throw new Error('Per-alias Gas & IKA Tank spend cap exceeded.');
    }
  }
  current.spentThisMonthUsdcUnits = (parseUnits(current.spentThisMonthUsdcUnits) + usdcCost).toString();
  if (alias) {
    current.aliases = current.aliases.map((item) =>
      item.id === alias.id && item.kind === alias.kind
        ? { ...item, spentUsdcUnits: (parseUnits(item.spentUsdcUnits) + usdcCost).toString() }
        : item,
    );
  }
  current.updatedAt = now;
  return current;
}

export function tankKvKey(owner: string): string {
  return `tank:${normalizeSuiAddress(owner)}`;
}

export function tankAliasIndexKey(id: string): string {
  return `tank-alias:${id.trim().toLowerCase()}`;
}

export function publicTank(tank: GasIkaTank): PublicGasIkaTank {
  return {
    ...cloneTank(tank),
    remainingUsdcUnits: remainingMonthlyBudget(tank).toString(),
    needsTopUp: needsTopUp(tank),
  };
}
