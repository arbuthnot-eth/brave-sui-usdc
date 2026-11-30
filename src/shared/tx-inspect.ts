/**
 * Gasless Circle USDC intent inspection — TypeScript twin of
 * `sui_inspect_gasless_usdc_tx` in native/sui_core_ffi. Used by the
 * extension confirmation sheet and by POST /api/tx/inspect so a human
 * (and a hardware / passkey signer) always sees the same preview and
 * Blake2b-256 digest before any signature.
 */
import { blake2b } from '@noble/hashes/blake2.js';
import { MIN_USDC_BASE_UNITS, USDC_TYPES, type SuiNetwork } from './config';
import { detectAddressPoisoning, validateNameForDisplay, type NameDisplayResult, type PoisoningRisk } from './name-guard';
import { formatUsdcAmount, isZeroAddress, parseUsdc, UsdcValidationError } from './usdc';

export const SEND_FUNDS_TARGET = '0x2::balance::send_funds';
export const DEFAULT_MAX_GAS_BUDGET_MIST = 50_000_000n;
export const FLAG_REJECT_SELF_TRANSFER = 1;

export type InspectErrorCode =
  | 'INVALID_ARGUMENT'
  | 'INVALID_ADDRESS'
  | 'AMOUNT_TOO_SMALL'
  | 'ZERO_ADDRESS'
  | 'SELF_TRANSFER'
  | 'UNKNOWN_COIN_TYPE'
  | 'INVALID_TARGET'
  | 'GAS_BUDGET_TOO_HIGH'
  | 'NAME_REJECTED'
  | 'ADDRESS_POISONING';

export type InspectRequest = {
  sender: string;
  recipient: string;
  recipientAddress?: string;
  amount?: string;
  amountBaseUnits?: string | number | bigint;
  network?: SuiNetwork;
  sponsor?: string;
  gasBudgetMist?: string | number | bigint;
  maxGasBudgetMist?: string | number | bigint;
  rejectSelfTransfer?: boolean;
  target?: string;
  coinType?: string;
  knownAddresses?: string[];
};

export type InspectPreview = {
  summary: string;
  amount: string;
  amountBaseUnits: string;
  sender: string;
  recipient: string;
  recipientInput: string;
  coinType: string;
  target: string;
  sponsor: string | null;
  gasBudgetMist: string;
  maxGasBudgetMist: string;
  networkFee: '$0.00 (Gas Sponsored)';
  permission: 'Transfers exact USDC amount only -- no token approvals or object drainage';
  digest: string;
  nameGuard: NameDisplayResult | null;
  poisoning: PoisoningRisk;
};

export type InspectOk = { ok: true; preview: InspectPreview };
export type InspectErr = { ok: false; error: string; code: InspectErrorCode };
export type InspectResult = InspectOk | InspectErr;

const ERROR_TEXT: Record<InspectErrorCode, string> = {
  INVALID_ARGUMENT: 'The transfer preview is missing a required field.',
  INVALID_ADDRESS: 'A Sui address in this transfer is malformed.',
  AMOUNT_TOO_SMALL: 'The minimum send is 0.01 USDC.',
  ZERO_ADDRESS: 'The zero address cannot send or receive USDC.',
  SELF_TRANSFER: 'This transfer would send USDC to the same address that is paying.',
  UNKNOWN_COIN_TYPE: 'Only official Circle USDC is accepted for gasless sends.',
  INVALID_TARGET: 'Only 0x2::balance::send_funds is allowed. Approvals and object drainage are rejected.',
  GAS_BUDGET_TOO_HIGH: 'The gas budget exceeds the configured cap.',
  NAME_REJECTED: 'The recipient name failed the anti-spoofing check.',
  ADDRESS_POISONING: 'The recipient looks like a known address (possible address poisoning).',
};

function fail(code: InspectErrorCode, error?: string): InspectErr {
  return { ok: false, error: error ?? ERROR_TEXT[code], code };
}

function asBigInt(value: string | number | bigint | undefined, fallback: bigint): bigint {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0 || !Number.isInteger(value)) {
      throw new Error('INVALID_ARGUMENT');
    }
    return BigInt(value);
  }
  const t = String(value).trim();
  if (!/^\d+$/.test(t)) throw new Error('INVALID_ARGUMENT');
  return BigInt(t);
}

function officialUsdcType(coinType: string | undefined, network: SuiNetwork): string {
  const trimmed = (coinType ?? '').trim();
  if (!trimmed) return USDC_TYPES[network];
  if (trimmed === USDC_TYPES.mainnet || trimmed === USDC_TYPES.testnet) return trimmed;
  throw new Error('UNKNOWN_COIN_TYPE');
}

function officialTarget(target: string | undefined): string {
  const trimmed = (target ?? '').trim();
  if (!trimmed || trimmed === SEND_FUNDS_TARGET) return SEND_FUNDS_TARGET;
  throw new Error('INVALID_TARGET');
}

function looksLikeName(value: string): boolean {
  const t = value.trim();
  if (!t || t.startsWith('0x') || t.startsWith('0X')) return false;
  return t.includes('.') || t.includes('@') || t.includes('/');
}

function looksLikeAddress(value: string): boolean {
  const t = value.trim();
  return /^0x[0-9a-fA-F]+$/.test(t) || /^[0-9a-fA-F]{8,64}$/.test(t);
}

/** Normalize like the Rust FFI (optional 0x, 1..=64 hex, left-padded). */
export function normalizeInspectAddress(input: string): string {
  return normalizeSuiAddressFlexible(input);
}

function normalizeSuiAddressFlexible(input: string): string {
  const trimmed = input.trim();
  const hex = trimmed.startsWith('0x') || trimmed.startsWith('0X') ? trimmed.slice(2) : trimmed;
  if (!hex || hex.length > 64 || !/^[0-9a-fA-F]+$/.test(hex)) {
    throw new Error('INVALID_ADDRESS');
  }
  return `0x${hex.toLowerCase().padStart(64, '0')}`;
}

function bcsUleb128(value: number, out: number[]): void {
  let n = value;
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  out.push(n);
}

function bcsString(value: string, out: number[]): void {
  const bytes = new TextEncoder().encode(value);
  bcsUleb128(bytes.length, out);
  for (const b of bytes) out.push(b);
}

export function buildGaslessUsdcSendDigest(
  sender: string,
  recipient: string,
  amount: bigint,
  coinType: string,
): string {
  const out: number[] = [];
  bcsString(SEND_FUNDS_TARGET, out);
  bcsString(coinType, out);
  const senderBytes = hexTo32(sender);
  const recipientBytes = hexTo32(recipient);
  out.push(...senderBytes, ...recipientBytes);
  const amt = BufferFromU64(amount);
  out.push(...amt);
  const digest = blake2b(new Uint8Array(out), { dkLen: 32 });
  return `0x${toHex(digest)}`;
}

function hexTo32(address: string): number[] {
  const hex = address.startsWith('0x') ? address.slice(2) : address;
  const out: number[] = [];
  for (let i = 0; i < 64; i += 2) out.push(parseInt(hex.slice(i, i + 2), 16));
  return out;
}

function BufferFromU64(value: bigint): number[] {
  const out = new Array<number>(8).fill(0);
  let n = value;
  for (let i = 0; i < 8; i++) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function shortDigest(digest: string): string {
  if (digest.length <= 18) return digest;
  return `${digest.slice(0, 10)}…${digest.slice(-8)}`;
}

function parseAmount(req: InspectRequest): bigint {
  if (req.amountBaseUnits !== undefined && req.amountBaseUnits !== '') {
    return asBigInt(req.amountBaseUnits, 0n);
  }
  if (req.amount !== undefined && req.amount !== '') {
    return parseUsdc(String(req.amount));
  }
  throw new Error('INVALID_ARGUMENT');
}

export function inspectGaslessUsdcTx(req: InspectRequest): InspectResult {
  try {
    if (!req || typeof req.sender !== 'string' || typeof req.recipient !== 'string') {
      return fail('INVALID_ARGUMENT');
    }
    const network: SuiNetwork = req.network === 'testnet' ? 'testnet' : 'mainnet';
    const target = officialTarget(req.target);
    const coinType = officialUsdcType(req.coinType, network);

    const recipientInput = req.recipient.trim();
    let nameGuard: NameDisplayResult | null = null;
    if (looksLikeName(recipientInput)) {
      nameGuard = validateNameForDisplay(recipientInput);
      if (nameGuard.status === 'rejected') {
        return fail('NAME_REJECTED', `Recipient name rejected: ${nameGuard.reason.replace(/-/g, ' ')}.`);
      }
    }

    const amount = parseAmount(req);
    if (amount < MIN_USDC_BASE_UNITS) return fail('AMOUNT_TOO_SMALL');

    const cap = asBigInt(req.maxGasBudgetMist, 0n) === 0n
      ? DEFAULT_MAX_GAS_BUDGET_MIST
      : asBigInt(req.maxGasBudgetMist, DEFAULT_MAX_GAS_BUDGET_MIST);
    const gasBudget = asBigInt(req.gasBudgetMist, 0n);
    if (gasBudget > cap) return fail('GAS_BUDGET_TOO_HIGH');

    const sender = normalizeSuiAddressFlexible(req.sender);
    const rawRecipient =
      req.recipientAddress?.trim() ||
      (looksLikeAddress(recipientInput) ? recipientInput : '');
    if (!rawRecipient) {
      return fail('INVALID_ARGUMENT', 'Resolve the recipient name to a Sui address before previewing the transfer.');
    }
    const recipient = normalizeSuiAddressFlexible(rawRecipient);

    if (isZeroAddress(sender) || isZeroAddress(recipient)) return fail('ZERO_ADDRESS');
    const rejectSelf = req.rejectSelfTransfer !== false;
    if (rejectSelf && sender === recipient) return fail('SELF_TRANSFER');

    let sponsor: string | null = null;
    const sponsorIn = (req.sponsor ?? '').trim();
    if (sponsorIn) {
      sponsor = normalizeSuiAddressFlexible(sponsorIn);
      if (isZeroAddress(sponsor)) return fail('ZERO_ADDRESS');
    }

    let poisoning: PoisoningRisk = 'none';
    for (const known of req.knownAddresses ?? []) {
      if (detectAddressPoisoning(recipient, known) === 'high') {
        poisoning = 'high';
        break;
      }
    }
    if (poisoning === 'high') return fail('ADDRESS_POISONING');

    const amountDisplay = formatUsdcAmount(amount);
    const digest = buildGaslessUsdcSendDigest(sender, recipient, amount, coinType);
    const summary = [
      `Send ${amountDisplay}`,
      `Target: ${target}`,
      `Coin: ${coinType}`,
      `From: ${sender}`,
      `To: ${recipient}`,
      `Sponsor: ${sponsor ?? 'none'}`,
      `Gas budget: ${gasBudget.toString()} MIST (cap ${cap.toString()} MIST)`,
      'Network fee: $0.00 (Gas Sponsored)',
      'Permission: Transfers exact USDC amount only -- no token approvals or object drainage',
    ].join('\n');

    return {
      ok: true,
      preview: {
        summary,
        amount: amountDisplay,
        amountBaseUnits: amount.toString(),
        sender,
        recipient,
        recipientInput,
        coinType,
        target,
        sponsor,
        gasBudgetMist: gasBudget.toString(),
        maxGasBudgetMist: cap.toString(),
        networkFee: '$0.00 (Gas Sponsored)',
        permission: 'Transfers exact USDC amount only -- no token approvals or object drainage',
        digest,
        nameGuard,
        poisoning,
      },
    };
  } catch (err) {
    if (err instanceof UsdcValidationError) {
      return fail('AMOUNT_TOO_SMALL', err.message);
    }
    const code = err instanceof Error ? err.message : '';
    if (code in ERROR_TEXT) return fail(code as InspectErrorCode);
    if (err instanceof Error && err.message.includes('0x')) {
      // normalizeSuiAddress from usdc.ts throws UsdcValidationError already.
    }
    return fail('INVALID_ARGUMENT', err instanceof Error ? err.message : 'Inspection failed.');
  }
}
