/**
 * Cross-chain Ambassador bounty and zero-fee USDC payout planning.
 *
 * Built for an Ohio LLC hiring ambassadors to ship open-source Brave
 * Browser Wallet contributions. Plans are unsigned previews — Passkey,
 * Brave Wallet, or WaaP must approve `0x2::balance::send_funds`. The
 * immutable audit receipt is ready to pin to Walrus for bookkeeping,
 * 1099-NEC, and W-8BEN records.
 */

import { MIN_USDC_BASE_UNITS } from './config';
import { formatUsdcFixed, parseUsdc, UsdcValidationError } from './usdc';
import { isSuiAddress } from './x402';

export const AMBASSADOR_LLC_NAME = 'Ohio LLC';
export const ZERO_FEE_SEND = '0x2::balance::send_funds' as const;

export type AmbassadorChain = 'sui' | 'solana' | 'evm' | 'btc';
export type BountyStatus = 'open' | 'pr_verified' | 'ready_to_pay' | 'paid';

export interface AmbassadorProfile {
  handle: string;
  ensOrSuiAlias: string;
  resolvedSuiAddress?: string;
  primarySolanaAddress?: string;
  evmAddress?: string;
  btcAddress?: string;
  chains: AmbassadorChain[];
  githubUsername: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface BountyClaim {
  id: string;
  ambassadorHandle: string;
  prUrl: string;
  amountUsdcUnits: string;
  status: BountyStatus;
  walrusReceiptBlobId?: string;
  txDigest?: string;
  createdAtMs: number;
  paidAtMs?: number;
  prTitle?: string;
  prState?: string;
  prMerged?: boolean;
  githubOwner?: string;
  githubRepo?: string;
  githubNumber?: number;
}

export interface GithubPullRequestRef {
  owner: string;
  repo: string;
  number: number;
  url: string;
}

export interface AmbassadorAuditReceipt {
  kind: 'ambassador-bounty-payout';
  version: 1;
  llc: typeof AMBASSADOR_LLC_NAME;
  bountyId: string;
  ambassadorHandle: string;
  githubUsername: string;
  prUrl: string;
  recipientAlias: string;
  resolvedSuiAddress: string;
  amountUsdcUnits: string;
  amountUsdc: string;
  method: typeof ZERO_FEE_SEND;
  gasless: true;
  autoSign: false;
  timestampMs: number;
  recordUse: Array<'bookkeeping' | '1099-NEC' | 'W-8BEN'>;
}

export interface AmbassadorPayoutPlan {
  bountyId: string;
  ambassadorHandle: string;
  recipientAlias: string;
  resolvedSuiAddress: string;
  amountUsdcUnits: string;
  amountUsdc: string;
  method: typeof ZERO_FEE_SEND;
  gasless: true;
  autoSign: false;
  note: string;
  auditReceipt: AmbassadorAuditReceipt;
  walrusPublishHint: 'PUT /api/walrus/publish';
}

export type PayoutPlanFailure =
  | 'amount'
  | 'recipient'
  | 'ambassador';

export function normalizeAmbassadorHandle(handle: string): string {
  return handle.trim().replace(/^@/, '').toLowerCase();
}

export function parseGithubPullRequest(raw: string): GithubPullRequestRef | null {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'https:' || url.hostname !== 'github.com') return null;
    const match = url.pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/);
    if (!match) return null;
    return {
      owner: match[1],
      repo: match[2],
      number: Number(match[3]),
      url: `https://github.com/${match[1]}/${match[2]}/pull/${match[3]}`,
    };
  } catch {
    return null;
  }
}

export function githubPullsApiUrl(ref: GithubPullRequestRef): string {
  return `https://api.github.com/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}`;
}

export function parseBountyAmountUnits(amount: string | number | bigint): bigint {
  if (typeof amount === 'bigint') return amount;
  if (typeof amount === 'number') {
    if (!Number.isFinite(amount) || amount <= 0) throw new UsdcValidationError('Enter a valid USDC amount.');
    return BigInt(Math.round(amount * 1_000_000));
  }
  const text = amount.trim();
  if (/^[0-9]+$/.test(text) && text.length >= 5) return BigInt(text);
  return parseUsdc(text);
}

export function inferAmbassadorChains(profile: Pick<AmbassadorProfile, 'resolvedSuiAddress' | 'primarySolanaAddress' | 'evmAddress' | 'btcAddress' | 'ensOrSuiAlias'>): AmbassadorChain[] {
  const chains: AmbassadorChain[] = [];
  if (profile.resolvedSuiAddress || profile.ensOrSuiAlias.toLowerCase().endsWith('.sui') || isSuiAddress(profile.ensOrSuiAlias)) chains.push('sui');
  if (profile.primarySolanaAddress) chains.push('solana');
  if (profile.evmAddress || profile.ensOrSuiAlias.toLowerCase().endsWith('.eth')) chains.push('evm');
  if (profile.btcAddress) chains.push('btc');
  if (chains.length === 0) chains.push('sui');
  return [...new Set(chains)];
}

/**
 * Build an unsigned zero-fee USDC payout plan and an immutable audit receipt.
 * Never auto-signs. The Web3 wallet must approve the transfer.
 */
export async function buildAmbassadorUsdcPayoutPlan(input: {
  ambassador: Pick<AmbassadorProfile, 'handle' | 'ensOrSuiAlias' | 'resolvedSuiAddress' | 'githubUsername'>;
  amountUsdcUnits: string | number | bigint;
  bountyId: string;
  prUrl: string;
  now?: number;
  resolveSuiAddress?: (alias: string) => Promise<string | null>;
}): Promise<AmbassadorPayoutPlan> {
  const handle = normalizeAmbassadorHandle(input.ambassador.handle);
  if (!handle) {
    throw new AmbassadorPayoutError('ambassador', 'Ambassador handle is required');
  }
  const amount = parseBountyAmountUnits(input.amountUsdcUnits);
  if (amount < MIN_USDC_BASE_UNITS) {
    throw new AmbassadorPayoutError('amount', 'Ambassador payouts must be at least 0.01 USDC for protocol-gasless 0x2::balance::send_funds');
  }

  const alias = input.ambassador.ensOrSuiAlias.trim();
  let resolved = input.ambassador.resolvedSuiAddress?.trim();
  if (!resolved && isSuiAddress(alias)) resolved = alias;
  if (!resolved && input.resolveSuiAddress) {
    resolved = (await input.resolveSuiAddress(alias)) ?? undefined;
  }
  if (!resolved || !isSuiAddress(resolved)) {
    throw new AmbassadorPayoutError('recipient', 'Could not resolve a Sui payout address from the ambassador .eth (coin type 784), .sui, or raw Sui address');
  }

  const now = input.now ?? Date.now();
  const amountUsdc = formatUsdcFixed(amount, 2);
  const prUrl = parseGithubPullRequest(input.prUrl)?.url ?? input.prUrl.trim();
  const auditReceipt: AmbassadorAuditReceipt = {
    kind: 'ambassador-bounty-payout',
    version: 1,
    llc: AMBASSADOR_LLC_NAME,
    bountyId: input.bountyId,
    ambassadorHandle: handle,
    githubUsername: input.ambassador.githubUsername || handle,
    prUrl,
    recipientAlias: alias,
    resolvedSuiAddress: resolved,
    amountUsdcUnits: amount.toString(),
    amountUsdc,
    method: ZERO_FEE_SEND,
    gasless: true,
    autoSign: false,
    timestampMs: now,
    recordUse: ['bookkeeping', '1099-NEC', 'W-8BEN'],
  };

  return {
    bountyId: input.bountyId,
    ambassadorHandle: handle,
    recipientAlias: alias,
    resolvedSuiAddress: resolved,
    amountUsdcUnits: amount.toString(),
    amountUsdc,
    method: ZERO_FEE_SEND,
    gasless: true,
    autoSign: false,
    note: 'Unsigned preview only — approve this zero-fee send_funds transfer with Passkey, Brave Wallet, or WaaP. Nothing is signed automatically.',
    auditReceipt,
    walrusPublishHint: 'PUT /api/walrus/publish',
  };
}

export class AmbassadorPayoutError extends Error {
  readonly reason: PayoutPlanFailure;
  constructor(reason: PayoutPlanFailure, message: string) {
    super(message);
    this.name = 'AmbassadorPayoutError';
    this.reason = reason;
  }
}

export function auditReceiptJson(receipt: AmbassadorAuditReceipt): string {
  return JSON.stringify(receipt);
}

export function auditReceiptBytes(receipt: AmbassadorAuditReceipt): Uint8Array {
  return new TextEncoder().encode(auditReceiptJson(receipt));
}
