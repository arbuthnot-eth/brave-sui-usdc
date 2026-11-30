/**
 * Single-call address lookup: any public EVM / Sui / Solana address
 * (or a pasted .eth / .sui name) → verified ENS universal username plus
 * the primary Solana (501) address and other ENSIP-9 coin records.
 */
import {
  ENS_COIN_TYPE,
  inferCoinTypeFromAddress,
  isEnsName,
  parseCoinType,
  type EnsResolveResult,
  type EnsReverseResult,
} from './ens';
import { looksLikeSuins } from './usdc';
import { trimTrailingSlash } from './config';

export type LookupKind = 'evm' | 'sui' | 'sol' | 'ens' | 'suins';

export interface DetectedLookup {
  kind: LookupKind;
  query: string;
  coinType?: number;
  display: string;
}

export interface EnsLookupResult {
  ok: true;
  query: string;
  kind: LookupKind;
  coinType?: number;
  address?: string;
  name?: string;
  suinsName?: string;
  verified: boolean;
  source?: 'ens' | 'suins';
  reverseName?: string;
  primarySolanaAddress?: string;
  solAddress?: string;
  suiAddress?: string;
  evmAddress?: string;
  btcAddress?: string;
  avatar?: string;
  description?: string;
  resolver?: string;
  walrusBlobId?: string;
  attested?: boolean;
}

export function detectLookupInput(input: string, coinTypeInput?: string | number | null): DetectedLookup {
  const query = input.trim();
  if (!query) throw new Error('Enter an address or name to look up.');
  const override = parseCoinType(coinTypeInput);
  if (looksLikeSuins(query)) {
    return { kind: 'suins', query: query.toLowerCase(), coinType: ENS_COIN_TYPE.sui, display: query.toLowerCase() };
  }
  if (isEnsName(query)) {
    return { kind: 'ens', query: query.toLowerCase(), display: query.toLowerCase(), coinType: override };
  }
  const coinType = override ?? inferCoinTypeFromAddress(query);
  if (coinType === ENS_COIN_TYPE.eth) return { kind: 'evm', query, coinType, display: query };
  if (coinType === ENS_COIN_TYPE.sui) return { kind: 'sui', query, coinType, display: query };
  if (coinType === ENS_COIN_TYPE.sol) return { kind: 'sol', query, coinType, display: query };
  throw new Error('Enter an EVM, Sui, or Solana address, or a .eth / .sui name.');
}

export function lookupKindFromCoinType(coinType: number): LookupKind {
  if (coinType === ENS_COIN_TYPE.eth) return 'evm';
  if (coinType === ENS_COIN_TYPE.sui) return 'sui';
  if (coinType === ENS_COIN_TYPE.sol) return 'sol';
  throw new Error(`Unsupported coin type ${coinType}.`);
}

export function assembleLookupResult(input: {
  detected: DetectedLookup;
  reverse?: EnsReverseResult;
  forward?: EnsResolveResult;
  suinsName?: string;
  walrusBlobId?: string;
  attested?: boolean;
}): EnsLookupResult {
  const forward = input.forward;
  const reverse = input.reverse;
  const name = forward?.name || reverse?.name;
  const verified = Boolean(reverse?.verified || (input.detected.kind === 'ens' && name));
  const sol = forward?.solAddress;
  return {
    ok: true,
    query: input.detected.display,
    kind: input.detected.kind,
    coinType: reverse?.coinType ?? input.detected.coinType,
    address: reverse?.address,
    name,
    suinsName: input.suinsName ?? (reverse?.source === 'suins' ? reverse.name : undefined),
    verified,
    source: reverse?.source ?? (name ? 'ens' : undefined),
    reverseName: reverse?.reverseName,
    primarySolanaAddress: sol,
    solAddress: sol,
    suiAddress: forward?.suiAddress,
    evmAddress: forward?.evmAddress,
    btcAddress: forward?.btcAddress,
    avatar: forward?.avatar,
    description: forward?.description,
    resolver: forward?.resolver,
    walrusBlobId: input.walrusBlobId,
    attested: input.attested,
  };
}

export function ensLookupUrl(workerBaseUrl: string, address: string, opts?: { coinType?: number | string; walrus?: boolean }): string {
  const url = new URL(`${trimTrailingSlash(workerBaseUrl)}/api/ens/lookup`);
  url.searchParams.set('address', address);
  if (opts?.coinType != null) url.searchParams.set('coinType', String(opts.coinType));
  if (opts?.walrus) url.searchParams.set('walrus', 'true');
  return url.toString();
}

export async function lookupAddress(
  workerBaseUrl: string,
  address: string,
  opts?: { coinType?: number | string; walrus?: boolean },
): Promise<EnsLookupResult> {
  const response = await fetch(ensLookupUrl(workerBaseUrl, address, opts));
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || body.ok === false) {
    throw new Error(typeof body.error === 'string' ? body.error : 'Address lookup failed.');
  }
  return body as unknown as EnsLookupResult;
}
