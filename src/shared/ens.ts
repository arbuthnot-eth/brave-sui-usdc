/**
 * ENS Universal Username helpers (ENSIP-9 / SLIP-44).
 *
 * Pure TypeScript: EIP-137 namehash, RFC 1035 DNS encoding, coin-type
 * encode/decode, and the Sui-alias → Ika dWallet → ENS record mapping.
 * The extension never talks to an Ethereum RPC; it calls the Worker
 * (`GET /api/ens/resolve` and `GET /api/ens/reverse`).
 */
import { keccak_256 } from '@noble/hashes/sha3.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import { trimTrailingSlash } from './config';

/** SLIP-44 coin types used as ENSIP-9 `addr(bytes32,uint256)` ids. */
export const ENS_COIN_TYPE = {
  btc: 0,
  eth: 60,
  sol: 501,
  sui: 784,
} as const;

export type EnsChain = keyof typeof ENS_COIN_TYPE;

export const ENS_COIN_TYPES: Record<EnsChain, number> = ENS_COIN_TYPE;

/** ENSIP-11: EVM L2 coin type = `0x80000000 | chainId`. Ethereum mainnet stays 60. */
export const ENSIP11_COIN_TYPE_FLAG = 0x8000_0000;

export const ENS_EVM_L2_CHAIN_ID = {
  optimism: 10,
  polygon: 137,
  arbitrum: 42161,
  base: 8453,
} as const;

export function evmChainIdToCoinType(chainId: number): number {
  if (!Number.isInteger(chainId) || chainId < 0 || chainId > 0x7fff_ffff) {
    throw new EnsResolutionError('Invalid EVM chain id.', 'invalid');
  }
  if (chainId === 1) return ENS_COIN_TYPE.eth;
  return (ENSIP11_COIN_TYPE_FLAG | chainId) >>> 0;
}

export function coinTypeToEvmChainId(coinType: number): number | undefined {
  if (coinType === ENS_COIN_TYPE.eth) return 1;
  if ((coinType & ENSIP11_COIN_TYPE_FLAG) !== 0) return (coinType & ~ENSIP11_COIN_TYPE_FLAG) >>> 0;
  return undefined;
}

export const ENS_EVM_L2_COIN_TYPE = {
  optimism: evmChainIdToCoinType(ENS_EVM_L2_CHAIN_ID.optimism),
  polygon: evmChainIdToCoinType(ENS_EVM_L2_CHAIN_ID.polygon),
  arbitrum: evmChainIdToCoinType(ENS_EVM_L2_CHAIN_ID.arbitrum),
  base: evmChainIdToCoinType(ENS_EVM_L2_CHAIN_ID.base),
} as const;

export const MVR_ENS_TEXT_KEYS = ['mvr.version', 'mvr.sui', 'mvr.abi', 'mvr.idl', 'mvr.walrus'] as const;

export const ZERO_NODE = '0x' + '00'.repeat(32);

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

export class EnsResolutionError extends Error {
  readonly code: 'invalid' | 'not-found' | 'no-sui-record' | 'network';

  constructor(message: string, code: EnsResolutionError['code'] = 'network') {
    super(message);
    this.name = 'EnsResolutionError';
    this.code = code;
  }
}

/** Basic UTS-46-lite: trim, lowercase, reject empty / oversized / illegal labels. */
export function normalizeEnsName(input: string): string {
  const name = input.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  if (!name) throw new EnsResolutionError('Enter an ENS name.', 'invalid');
  if (/[^a-z0-9.-]/.test(name)) {
    throw new EnsResolutionError('ENS names with non-ASCII labels are not supported in this client yet.', 'invalid');
  }
  const labels = name.split('.');
  if (labels.some((label) => !label || label.length > 63)) {
    throw new EnsResolutionError('Each ENS label must be 1–63 characters.', 'invalid');
  }
  if (labels.some((label) => label.startsWith('-') || label.endsWith('-'))) {
    throw new EnsResolutionError('ENS labels cannot start or end with a hyphen.', 'invalid');
  }
  return name;
}

export function isEnsName(value: string): boolean {
  const trimmed = value.trim().toLowerCase();
  if (!trimmed.includes('.') || trimmed.endsWith('.sui')) return false;
  if (trimmed.startsWith('0x')) return false;
  try {
    normalizeEnsName(trimmed);
    return true;
  } catch {
    return false;
  }
}

export function isEthEnsName(value: string): boolean {
  return isEnsName(value) && normalizeEnsName(value).endsWith('.eth');
}

/** EIP-137 namehash. */
export function namehash(name: string, opts?: { allowLongLabels?: boolean }): string {
  if (name === '' || name.trim() === '') return ZERO_NODE;
  const normalized = opts?.allowLongLabels ? normalizeEnsNameLoose(name) : normalizeEnsName(name);
  let node = new Uint8Array(32);
  const labels = normalized.split('.').reverse();
  for (const label of labels) {
    const labelHash = keccak_256(new TextEncoder().encode(label));
    node = keccak_256(Uint8Array.of(...node, ...labelHash));
  }
  return '0x' + BufferHex(node);
}

/**
 * Like normalizeEnsName, but allows labels up to 255 bytes so ENSIP-19
 * reverse names whose `addressAsHex` is 64 hex characters (32-byte Sui /
 * Solana keys) can still be hashed. The 63-character DNS cap continues to
 * apply to ordinary Universal Username lookups.
 */
export function normalizeEnsNameLoose(input: string): string {
  const name = input.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  if (!name) throw new EnsResolutionError('Enter an ENS name.', 'invalid');
  if (/[^a-z0-9.-]/.test(name)) {
    throw new EnsResolutionError('ENS names with non-ASCII labels are not supported in this client yet.', 'invalid');
  }
  const labels = name.split('.');
  if (labels.some((label) => !label || label.length > 255)) {
    throw new EnsResolutionError('Each ENS label must be 1–255 characters.', 'invalid');
  }
  if (labels.some((label) => label.startsWith('-') || label.endsWith('-'))) {
    throw new EnsResolutionError('ENS labels cannot start or end with a hyphen.', 'invalid');
  }
  return name;
}

function BufferHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** RFC 1035 DNS wire encoding of a normalized ENS name, including the root zero. */
export function dnsEncode(name: string): Uint8Array {
  const normalized = name === '' ? '' : normalizeEnsName(name);
  if (!normalized) return Uint8Array.of(0);
  const labels = normalized.split('.');
  const parts: number[] = [];
  for (const label of labels) {
    const bytes = new TextEncoder().encode(label);
    parts.push(bytes.length, ...bytes);
  }
  parts.push(0);
  return Uint8Array.from(parts);
}

export function dnsEncodeHex(name: string): string {
  return '0x' + BufferHex(dnsEncode(name));
}

/** ENSIP-19: `coinTypeAsHex` is the hex form of the coin type with no 0x and no leading zeros. */
export function coinTypeAsHex(coinType: number | bigint): string {
  const value = BigInt(coinType);
  if (value < 0n) throw new Error('coinType must be non-negative.');
  return value.toString(16);
}

/** ENSIP-19: prefix-free lowercase hex of the ENSIP-9 address bytes. */
export function addressAsHex(addressBytes: Uint8Array): string {
  return BufferHex(addressBytes);
}

/**
 * ENSIP-19 reverse name:
 *   coin 60            → `<addressAsHex>.addr.reverse`
 *   coin 0x80000000    → `<addressAsHex>.default.reverse`
 *   every other coin   → `<addressAsHex>.<coinTypeAsHex>.reverse`
 *
 * Sui SLIP-44 784 = 0x310 → `<64-hex>.310.reverse`.
 * Solana SLIP-44 501 = 0x1f5 → `<64-hex>.1f5.reverse`.
 */
export function ensip19ReverseName(addressBytes: Uint8Array, coinType: number): string {
  const addr = addressAsHex(addressBytes);
  if (coinType === 60) return `${addr}.addr.reverse`;
  if (coinType === 0x8000_0000) return `${addr}.default.reverse`;
  return `${addr}.${coinTypeAsHex(coinType)}.reverse`;
}

export function ensip19ReverseNode(addressBytes: Uint8Array, coinType: number): string {
  return namehash(ensip19ReverseName(addressBytes, coinType), { allowLongLabels: true });
}

export function parseCoinType(input?: string | number | null): number | undefined {
  if (input == null || input === '') return undefined;
  if (typeof input === 'number') {
    if (!Number.isInteger(input) || input < 0) throw new Error('Invalid coin type.');
    return input;
  }
  const t = String(input).trim().toLowerCase();
  if (!t) return undefined;
  if (t === 'eth' || t === 'evm') return ENS_COIN_TYPE.eth;
  if (t === 'sui') return ENS_COIN_TYPE.sui;
  if (t === 'sol' || t === 'solana') return ENS_COIN_TYPE.sol;
  if (t === 'btc' || t === 'bitcoin') return ENS_COIN_TYPE.btc;
  if (t.startsWith('0x')) {
    const n = Number(BigInt(t));
    if (!Number.isInteger(n) || n < 0) throw new Error('Invalid coin type.');
    return n;
  }
  if (!/^\d+$/.test(t)) throw new Error('Invalid coin type.');
  return Number(t);
}

export function inferCoinTypeFromAddress(address: string): number {
  const t = address.trim();
  if (!t) throw new EnsResolutionError('Enter an address to reverse-resolve.', 'invalid');
  if (t.includes('.')) throw new EnsResolutionError('Reverse lookup expects an EVM, Sui, or Solana address, not a name.', 'invalid');
  const hex = t.replace(/^0x/i, '');
  if (/^[0-9a-fA-F]{40}$/.test(hex)) return ENS_COIN_TYPE.eth;
  if (/^[0-9a-fA-F]{64}$/.test(hex)) return ENS_COIN_TYPE.sui;
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(t)) return ENS_COIN_TYPE.sol;
  throw new EnsResolutionError('Enter a 20-byte EVM address, 32-byte Sui address, or Solana public key.', 'invalid');
}

export function evmAddressBytes(address: string): Uint8Array {
  return encodeEvmCoinAddress(address);
}

export function suiAddressBytes(address: string): Uint8Array {
  return encodeSuiCoinAddress(address);
}

export function addressBytesForCoin(address: string, coinType: number): Uint8Array {
  if (coinType === ENS_COIN_TYPE.eth) return evmAddressBytes(address);
  if (coinType === ENS_COIN_TYPE.sui) return suiAddressBytes(address);
  if (coinType === ENS_COIN_TYPE.sol) return solanaPublicKeyBytes(address);
  throw new EnsResolutionError(`Unsupported coin type ${coinType} for reverse resolution.`, 'invalid');
}

export function displayAddressForCoin(addressBytes: Uint8Array, coinType: number): string {
  if (coinType === ENS_COIN_TYPE.eth) return '0x' + addressAsHex(addressBytes);
  if (coinType === ENS_COIN_TYPE.sui) return '0x' + addressAsHex(addressBytes);
  if (coinType === ENS_COIN_TYPE.sol) return base58Encode(addressBytes);
  return '0x' + addressAsHex(addressBytes);
}

export function forwardAddressesMatch(
  expected: Uint8Array,
  resolved: Uint8Array | string | null | undefined,
  coinType: number,
): boolean {
  if (resolved == null || resolved === '') return false;
  try {
    const actual = typeof resolved === 'string' ? addressBytesForCoin(resolved, coinType) : resolved;
    if (expected.length !== actual.length) return false;
    let diff = 0;
    for (let i = 0; i < expected.length; i++) diff |= expected[i] ^ actual[i];
    return diff === 0;
  } catch {
    return false;
  }
}

export function resolvedAddressForCoin(result: {
  evmAddress?: string;
  suiAddress?: string;
  solAddress?: string;
  btcAddress?: string;
}, coinType: number): string | undefined {
  if (coinType === ENS_COIN_TYPE.eth) return result.evmAddress;
  if (coinType === ENS_COIN_TYPE.sui) return result.suiAddress;
  if (coinType === ENS_COIN_TYPE.sol) return result.solAddress;
  if (coinType === ENS_COIN_TYPE.btc) return result.btcAddress;
  return undefined;
}

export function encodeSuiCoinAddress(address: string): Uint8Array {
  const normalized = normalizeSuiAddress(address);
  const hex = normalized.slice(2);
  if (hex.length !== 64) throw new Error('Sui addresses must be 32 bytes.');
  return hexToRaw(hex);
}

export function decodeSuiCoinAddress(data: Uint8Array): string | undefined {
  if (isEmptyBytes(data)) return undefined;
  const bytes = data.length === 32 ? data : data.length === 64 && isLeadingZeros(data, 32) ? data.slice(32) : data;
  if (bytes.length !== 32) throw new Error('Sui coin type 784 expects 32 raw bytes.');
  if (bytes.every((b) => b === 0)) return undefined;
  return normalizeSuiAddress('0x' + BufferHex(bytes));
}

export function encodeEvmCoinAddress(address: string): Uint8Array {
  const hex = address.trim().toLowerCase().replace(/^0x/, '');
  if (hex.length !== 40 || !/^[0-9a-f]+$/.test(hex)) throw new Error('EVM addresses must be 20 bytes.');
  return hexToRaw(hex);
}

export function decodeEvmCoinAddress(data: Uint8Array): string | undefined {
  if (isEmptyBytes(data)) return undefined;
  const bytes = data.length === 20 ? data : data.length === 32 && isLeadingZeros(data, 12) ? data.slice(12) : data;
  if (bytes.length !== 20) throw new Error('EVM coin type 60 expects 20 bytes.');
  if (bytes.every((b) => b === 0)) return undefined;
  return '0x' + BufferHex(bytes);
}

export function encodeSolCoinAddress(address: string): Uint8Array {
  const bytes = base58Decode(address.trim());
  if (bytes.length !== 32) throw new Error('Solana addresses must be 32 bytes.');
  return bytes;
}

export function decodeSolCoinAddress(data: Uint8Array): string | undefined {
  if (isEmptyBytes(data)) return undefined;
  if (data.length !== 32) throw new Error('Solana coin type 501 expects 32 raw bytes.');
  if (data.every((b) => b === 0)) return undefined;
  return base58Encode(data);
}

/** ENSIP-9 coin type 0 stores a Bitcoin scriptPubKey (P2WPKH `0014{20}` for Ika). */
export function encodeBtcCoinAddress(address: string): Uint8Array {
  const trimmed = address.trim();
  if (trimmed.toLowerCase().startsWith('bc1')) {
    const { version, program } = decodeBech32('bc', trimmed);
    if (version === 0 && program.length === 20) return Uint8Array.of(0x00, 0x14, ...program);
    if (version === 0 && program.length === 32) return Uint8Array.of(0x00, 0x20, ...program);
    if (version === 1 && program.length === 32) return Uint8Array.of(0x51, 0x20, ...program);
    throw new Error('Unsupported Bitcoin witness program.');
  }
  if (/^[13]/.test(trimmed)) {
    const payload = base58CheckDecode(trimmed);
    if (payload[0] === 0x00 && payload.length === 21) {
      return Uint8Array.of(0x76, 0xa9, 0x14, ...payload.slice(1), 0x88, 0xac);
    }
    if (payload[0] === 0x05 && payload.length === 21) {
      return Uint8Array.of(0xa9, 0x14, ...payload.slice(1), 0x87);
    }
  }
  throw new Error('Unrecognized Bitcoin address.');
}

export function decodeBtcCoinAddress(data: Uint8Array): string | undefined {
  if (isEmptyBytes(data)) return undefined;
  if (data.length === 22 && data[0] === 0x00 && data[1] === 0x14) {
    return encodeBech32('bc', 0, data.slice(2));
  }
  if (data.length === 34 && data[0] === 0x00 && data[1] === 0x20) {
    return encodeBech32('bc', 0, data.slice(2));
  }
  if (data.length === 34 && data[0] === 0x51 && data[1] === 0x20) {
    return encodeBech32('bc', 1, data.slice(2));
  }
  if (data.length === 25 && data[0] === 0x76 && data[1] === 0xa9 && data[2] === 0x14 && data[23] === 0x88 && data[24] === 0xac) {
    return base58CheckEncode(Uint8Array.of(0x00, ...data.slice(3, 23)));
  }
  if (data.length === 20) return encodeBech32('bc', 0, data);
  throw new Error('Unrecognized Bitcoin coin-type encoding.');
}

export function encodeCoinAddress(chain: EnsChain, address: string): Uint8Array {
  if (chain === 'sui') return encodeSuiCoinAddress(address);
  if (chain === 'eth') return encodeEvmCoinAddress(address);
  if (chain === 'sol') return encodeSolCoinAddress(address);
  return encodeBtcCoinAddress(address);
}

export function decodeCoinAddress(chain: EnsChain, data: Uint8Array): string | undefined {
  if (chain === 'sui') return decodeSuiCoinAddress(data);
  if (chain === 'eth') return decodeEvmCoinAddress(data);
  if (chain === 'sol') return decodeSolCoinAddress(data);
  return decodeBtcCoinAddress(data);
}

export interface EnsResolveResult {
  ok: true;
  name: string;
  suiAddress?: string;
  evmAddress?: string;
  solAddress?: string;
  btcAddress?: string;
  avatar?: string;
  description?: string;
  resolver?: string;
  coinTypes: typeof ENS_COIN_TYPES;
}

export interface EnsReverseResult {
  ok: true;
  address: string;
  name: string;
  coinType?: number;
  reverseName?: string;
  verified?: boolean;
  source?: 'ens' | 'suins';
}

export interface SuiAlias {
  /** Normalized Sui address that owns `DWalletCap` and signs Ika DKG. */
  address: string;
  ensName?: string;
  suinsName?: string;
}

export function displaySuiAlias(alias: SuiAlias): string {
  return alias.ensName || alias.suinsName || alias.address;
}

export type EnsRecordStatus = 'match' | 'missing' | 'mismatch' | 'ready';

export interface EnsMultichainRecord {
  chain: EnsChain;
  coinType: number;
  expected?: string;
  actual?: string;
  status: EnsRecordStatus;
}

export interface EnsMultichainRecords {
  alias?: string;
  owner: string;
  resolver?: string;
  records: EnsMultichainRecord[];
  allMatch: boolean;
  readyToPublish: boolean;
}

export interface IkaDerivedAddresses {
  ethAddress?: string;
  btcAddress?: string;
  solAddress?: string;
}

/**
 * Build the exact ENSIP-9 / SLIP-44 record set a Sui alias should publish:
 * 784 (Sui owner), 60 (Ika EVM), 0 (Ika BTC), 501 (Ika SOL).
 * When `ens` is supplied (live `/api/ens/resolve`), each record is marked
 * match / missing / mismatch so the Account UI can offer a publish/sync.
 */
export function buildEnsMultichainRecords(input: {
  suiAddress: string;
  alias?: string;
  ika?: IkaDerivedAddresses;
  ens?: Partial<Pick<EnsResolveResult, 'suiAddress' | 'evmAddress' | 'btcAddress' | 'solAddress' | 'name' | 'resolver'>>;
}): EnsMultichainRecords {
  const owner = normalizeSuiAddress(input.suiAddress);
  const expected: Record<EnsChain, string | undefined> = {
    sui: owner,
    eth: normalizeComparable('eth', input.ika?.ethAddress),
    btc: normalizeComparable('btc', input.ika?.btcAddress),
    sol: normalizeComparable('sol', input.ika?.solAddress),
  };
  const actual: Record<EnsChain, string | undefined> = {
    sui: normalizeComparable('sui', input.ens?.suiAddress),
    eth: normalizeComparable('eth', input.ens?.evmAddress),
    btc: normalizeComparable('btc', input.ens?.btcAddress),
    sol: normalizeComparable('sol', input.ens?.solAddress),
  };
  const records: EnsMultichainRecord[] = (Object.keys(ENS_COIN_TYPE) as EnsChain[]).map((chain) => {
    const coinType = ENS_COIN_TYPE[chain];
    const exp = expected[chain];
    const act = actual[chain];
    let status: EnsRecordStatus;
    if (exp && act && addressesEqual(chain, exp, act)) status = 'match';
    else if (exp && !act) status = input.ens ? 'ready' : 'missing';
    else if (!exp && !act) status = 'missing';
    else if (!exp && act) status = 'missing';
    else status = 'mismatch';
    return { chain, coinType, expected: exp, actual: act, status };
  });
  // Stable display order: Sui, EVM, BTC, SOL (not object-key order of ENS_COIN_TYPE).
  const order: EnsChain[] = ['sui', 'eth', 'btc', 'sol'];
  records.sort((a, b) => order.indexOf(a.chain) - order.indexOf(b.chain));
  const comparable = records.filter((r) => r.expected);
  return {
    alias: input.alias || input.ens?.name,
    owner,
    resolver: input.ens?.resolver,
    records,
    allMatch: comparable.length > 0 && comparable.every((r) => r.status === 'match'),
    readyToPublish: comparable.some((r) => r.status === 'ready' || r.status === 'mismatch'),
  };
}

export function noSuiRecordMessage(name: string): string {
  return `${name} has no Sui (coin type 784) record set in ENS yet`;
}

export function ensResolveUrl(workerBaseUrl: string, name: string): string {
  return `${trimTrailingSlash(workerBaseUrl)}/api/ens/resolve?name=${encodeURIComponent(name)}`;
}

export function ensReverseUrl(workerBaseUrl: string, address: string): string {
  return `${trimTrailingSlash(workerBaseUrl)}/api/ens/reverse?address=${encodeURIComponent(address)}`;
}

export async function resolveEnsUniversal(name: string, workerBaseUrl: string): Promise<EnsResolveResult> {
  const normalized = normalizeEnsName(name);
  const response = await fetch(ensResolveUrl(workerBaseUrl, normalized));
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || body.ok === false) {
    const message = typeof body.error === 'string' ? body.error : `Could not resolve ${normalized}.`;
    const code = response.status === 404 ? 'not-found' : response.status === 400 ? 'invalid' : 'network';
    throw new EnsResolutionError(message, code);
  }
  return body as unknown as EnsResolveResult;
}

export async function reverseResolveEns(address: string, workerBaseUrl: string): Promise<EnsReverseResult> {
  const response = await fetch(ensReverseUrl(workerBaseUrl, address.trim()));
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || body.ok === false) {
    const message = typeof body.error === 'string' ? body.error : 'No primary ENS name for that address.';
    const code = response.status === 404 ? 'not-found' : response.status === 400 ? 'invalid' : 'network';
    throw new EnsResolutionError(message, code);
  }
  return body as unknown as EnsReverseResult;
}

/**
 * Resolve a `.eth` (or other ENS) name to the Sui coin-type 784 address.
 * Throws a precise error when the name exists but has no Sui record yet.
 */
export async function resolveEnsSuiAddress(name: string, workerBaseUrl: string): Promise<string> {
  const result = await resolveEnsUniversal(name, workerBaseUrl);
  if (result.suiAddress) return normalizeSuiAddress(result.suiAddress);
  throw new EnsResolutionError(noSuiRecordMessage(result.name || name), 'no-sui-record');
}

function normalizeComparable(chain: EnsChain, value?: string): string | undefined {
  if (!value) return undefined;
  try {
    if (chain === 'sui') return normalizeSuiAddress(value);
    if (chain === 'eth') return value.trim().toLowerCase();
    if (chain === 'btc') return value.trim().toLowerCase();
    return value.trim();
  } catch {
    return value.trim();
  }
}

function addressesEqual(chain: EnsChain, a: string, b: string): boolean {
  if (chain === 'sol') return a === b;
  return a.toLowerCase() === b.toLowerCase();
}

function hexToRaw(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function isEmptyBytes(data: Uint8Array): boolean {
  return data.length === 0 || data.every((b) => b === 0);
}

function isLeadingZeros(data: Uint8Array, count: number): boolean {
  for (let i = 0; i < count; i++) if (data[i] !== 0) return false;
  return true;
}

export function base58Encode(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;
  const digits = [0];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j++) {
      const value = digits[j] * 256 + carry;
      digits[j] = value % 58;
      carry = Math.floor(value / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  return '1'.repeat(zeros) + digits.reverse().map((d) => BASE58_ALPHABET[d]).join('');
}

export function base58Decode(value: string): Uint8Array {
  if (!value) return new Uint8Array();
  let zeros = 0;
  while (zeros < value.length && value[zeros] === '1') zeros += 1;
  const bytes = [0];
  for (let i = zeros; i < value.length; i++) {
    const index = BASE58_ALPHABET.indexOf(value[i]);
    if (index < 0) throw new Error('Invalid base58 character.');
    let carry = index;
    for (let j = 0; j < bytes.length; j++) {
      const next = bytes[j] * 58 + carry;
      bytes[j] = next & 0xff;
      carry = next >> 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  return Uint8Array.from([...Array(zeros).fill(0), ...bytes.reverse()]);
}


/** Accept a Solana pubkey as base58 or 32-byte lowercase/0x hex. */
export function solanaPublicKeyBytes(input: string): Uint8Array {
  const t = input.trim();
  if (!t) throw new Error('Enter a Solana public key.');
  const hex = t.replace(/^0x/i, '');
  if (/^[0-9a-fA-F]{64}$/.test(hex)) return hexToRaw(hex);
  const bytes = base58Decode(t);
  if (bytes.length !== 32) throw new Error('Solana public key must be 32 bytes.');
  return bytes;
}

function base58CheckEncode(payload: Uint8Array): string {
  const checksum = sha256(sha256(payload)).slice(0, 4);
  return base58Encode(Uint8Array.of(...payload, ...checksum));
}

function base58CheckDecode(address: string): Uint8Array {
  const raw = base58Decode(address);
  if (raw.length < 5) throw new Error('Invalid base58check address.');
  const payload = raw.slice(0, -4);
  const checksum = raw.slice(-4);
  const expected = sha256(sha256(payload)).slice(0, 4);
  if (BufferHex(checksum) !== BufferHex(expected)) throw new Error('Invalid Bitcoin checksum.');
  return payload;
}

function bech32Polymod(values: number[]): number {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const value of values) {
    const top = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ value;
    for (let i = 0; i < 5; i++) if ((top >> i) & 1) chk ^= GEN[i];
  }
  return chk;
}

function bech32HrpExpand(hrp: string): number[] {
  return [...hrp.split('').map((c) => c.charCodeAt(0) >> 5), 0, ...hrp.split('').map((c) => c.charCodeAt(0) & 31)];
}

function convertBits(data: number[] | Uint8Array, from: number, to: number, pad: boolean): number[] {
  let acc = 0;
  let bits = 0;
  const maxv = (1 << to) - 1;
  const out: number[] = [];
  for (const value of data) {
    if (value < 0 || value >> from) throw new Error('Invalid bech32 value.');
    acc = (acc << from) | value;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & maxv);
    }
  }
  if (pad) {
    if (bits > 0) out.push((acc << (to - bits)) & maxv);
  } else if (bits >= from || ((acc << (to - bits)) & maxv)) {
    throw new Error('Invalid bech32 padding.');
  }
  return out;
}

function encodeBech32(hrp: string, version: number, program: Uint8Array): string {
  const values = [version, ...convertBits(program, 8, 5, true)];
  const constChk = version === 0 ? 1 : 0x2bc830a3;
  const checksumMod = bech32Polymod([...bech32HrpExpand(hrp), ...values, 0, 0, 0, 0, 0, 0]) ^ constChk;
  const checksum = [0, 0, 0, 0, 0, 0].map((_, i) => (checksumMod >> (5 * (5 - i))) & 31);
  return `${hrp}1${[...values, ...checksum].map((v) => BECH32_CHARSET[v]).join('')}`;
}

function decodeBech32(expectedHrp: string, address: string): { version: number; program: Uint8Array } {
  const lower = address.toLowerCase();
  const pos = lower.lastIndexOf('1');
  if (pos < 1) throw new Error('Invalid bech32 address.');
  const hrp = lower.slice(0, pos);
  const data = lower.slice(pos + 1);
  if (hrp !== expectedHrp) throw new Error('Unexpected bech32 HRP.');
  const values = [...data].map((c) => {
    const idx = BECH32_CHARSET.indexOf(c);
    if (idx < 0) throw new Error('Invalid bech32 character.');
    return idx;
  });
  if (values.length < 7) throw new Error('Invalid bech32 address.');
  const version = values[0];
  const constChk = version === 0 ? 1 : 0x2bc830a3;
  if (bech32Polymod([...bech32HrpExpand(hrp), ...values]) !== constChk) throw new Error('Invalid bech32 checksum.');
  const program = Uint8Array.from(convertBits(values.slice(1, -6), 5, 8, false));
  return { version, program };
}
