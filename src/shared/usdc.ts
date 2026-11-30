import { MIN_USDC_BASE_UNITS, USDC_DECIMALS } from './config';

export class UsdcValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsdcValidationError';
  }
}

const ZERO_ADDRESS = '0x' + '0'.repeat(64);

/** Parse a human USDC amount (e.g. "12.34") into 6-decimal base units. */
export function parseUsdc(amount: string): bigint {
  const trimmed = amount.trim();
  if (!trimmed || !/^\d+(\.\d+)?$/.test(trimmed)) {
    throw new UsdcValidationError('Enter a valid USDC amount.');
  }
  const [wholeRaw, fracRaw = ''] = trimmed.split('.');
  if (fracRaw.length > USDC_DECIMALS) {
    throw new UsdcValidationError('USDC supports at most 6 decimal places.');
  }
  const whole = BigInt(wholeRaw || '0');
  const frac = BigInt(fracRaw.padEnd(USDC_DECIMALS, '0') || '0');
  const scale = 10n ** BigInt(USDC_DECIMALS);
  return whole * scale + frac;
}

/** Format base units as a display string, trimmed of trailing zeros. */
export function formatUsdc(units: bigint, opts?: { minFractionDigits?: number }): string {
  const negative = units < 0n;
  const value = negative ? -units : units;
  const scale = 10n ** BigInt(USDC_DECIMALS);
  const whole = value / scale;
  const frac = (value % scale).toString().padStart(USDC_DECIMALS, '0');
  const min = opts?.minFractionDigits ?? 0;
  let fracOut = frac;
  while (fracOut.length > min && fracOut.endsWith('0')) {
    fracOut = fracOut.slice(0, -1);
  }
  const body = fracOut.length > 0 ? `${whole}.${fracOut}` : whole.toString();
  return negative ? `-${body}` : body;
}

/** Format base units as `"1.00 USDC"` / `"0.0125 USDC"` with integer math only.
 *  At least two fractional digits; trailing zeros beyond that are dropped.
 *  Matches `format_usdc_amount` in native/sui_core_ffi. */
export function formatUsdcAmount(units: bigint): string {
  const negative = units < 0n;
  const value = negative ? -units : units;
  const scale = 10n ** BigInt(USDC_DECIMALS);
  const whole = value / scale;
  let frac = (value % scale).toString().padStart(USDC_DECIMALS, '0');
  while (frac.length > 2 && frac.endsWith('0')) {
    frac = frac.slice(0, -1);
  }
  const body = `${whole}.${frac} USDC`;
  return negative ? `-${body}` : body;
}

export function formatUsdcFixed(units: bigint, digits = 2): string {
  const negative = units < 0n;
  const value = negative ? -units : units;
  const scale = 10n ** BigInt(USDC_DECIMALS);
  const whole = value / scale;
  const frac = (value % scale).toString().padStart(USDC_DECIMALS, '0').slice(0, digits);
  const body = `${whole}.${frac.padEnd(digits, '0')}`;
  return negative ? `-${body}` : body;
}

export function validateSendAmount(units: bigint, balance: bigint): void {
  if (units <= 0n) {
    throw new UsdcValidationError('Enter an amount greater than zero.');
  }
  if (units < MIN_USDC_BASE_UNITS) {
    throw new UsdcValidationError('The minimum send is 0.01 USDC.');
  }
  if (units > balance) {
    throw new UsdcValidationError('Amount exceeds your USDC balance.');
  }
}

export function isValidSuiAddress(value: string): boolean {
  const v = value.trim().toLowerCase();
  if (!/^0x[0-9a-f]+$/.test(v)) return false;
  const hex = v.slice(2);
  return hex.length >= 1 && hex.length <= 64;
}

/** Normalize a Sui address to 0x + 64 hex chars. */
export function normalizeSuiAddress(value: string): string {
  const v = value.trim().toLowerCase();
  if (!v.startsWith('0x')) {
    throw new UsdcValidationError('Sui addresses must start with 0x.');
  }
  const hex = v.slice(2);
  if (!/^[0-9a-f]+$/.test(hex) || hex.length === 0 || hex.length > 64) {
    throw new UsdcValidationError('Enter a valid Sui address.');
  }
  return '0x' + hex.padStart(64, '0');
}

export function isZeroAddress(value: string): boolean {
  try {
    return normalizeSuiAddress(value) === ZERO_ADDRESS;
  } catch {
    return false;
  }
}

export function looksLikeSuins(value: string): boolean {
  const v = value.trim().toLowerCase();
  return v.endsWith('.sui') && v.length > 4 && /^[a-z0-9-]+\.sui$/.test(v);
}

export interface DenyList {
  addresses: Set<string>;
  source: 'local' | 'remote';
}

export function emptyDenyList(): DenyList {
  return { addresses: new Set<string>(), source: 'local' };
}

export function parseDenyListPayload(payload: unknown): string[] {
  if (Array.isArray(payload)) {
    return payload.filter((x): x is string => typeof x === 'string');
  }
  if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    const list = obj.addresses ?? obj.denied ?? obj.denyList ?? obj.blocked;
    if (Array.isArray(list)) {
      return list.filter((x): x is string => typeof x === 'string');
    }
  }
  throw new UsdcValidationError('Circle deny-list response was not recognized.');
}

export function checkRecipientAllowed(opts: {
  recipient: string;
  sender?: string;
  denyList?: DenyList;
}): string {
  const recipient = normalizeSuiAddress(opts.recipient);
  if (isZeroAddress(recipient)) {
    throw new UsdcValidationError('Cannot send to the zero address.');
  }
  if (opts.sender && normalizeSuiAddress(opts.sender) === recipient) {
    throw new UsdcValidationError('Choose a recipient other than your own address.');
  }
  if (opts.denyList?.addresses.has(recipient)) {
    throw new UsdcValidationError(
      'This recipient is on the Circle deny list. The transfer cannot be sent.',
    );
  }
  return recipient;
}
