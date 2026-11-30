/**
 * Worker single-call address lookup: reverse + forward ENS, optional
 * Walrus snapshot pin, optional Nautilus enclave attestation.
 */
import {
  assembleLookupResult,
  detectLookupInput,
  type EnsLookupResult,
} from '../../src/shared/ens-lookup';
import {
  NAUTILUS_INTENT_SCOPE,
  parseEnclaveSecretKey,
  signNautilusEnvelope,
  type NautilusAttestedEnvelope,
} from '../../src/shared/nautilus';
import { EnsHttpError, handleEnsResolve, handleEnsReverse } from './ens';
import { proxyPublish, type WalrusNetwork } from './walrus-proxy';

const SUI_GRAPHQL = {
  mainnet: 'https://graphql.mainnet.sui.io/graphql',
  testnet: 'https://graphql.testnet.sui.io/graphql',
} as const;

export interface LookupEnv extends Env {
  NAUTILUS_ENCLAVE_SECRET_KEY?: string;
  NAUTILUS_PCR0?: string;
}

export interface HandleEnsLookupOptions {
  coinType?: string | number | null;
  walrus?: boolean;
  network?: WalrusNetwork;
  now?: number;
  sign?: boolean;
}

export async function handleEnsLookup(
  input: string,
  env?: LookupEnv,
  fetchImpl: typeof fetch = fetch,
  opts: HandleEnsLookupOptions = {},
): Promise<EnsLookupResult & { attestation?: NautilusAttestedEnvelope<EnsLookupResult> }> {
  const detected = detectLookupInput(input, opts.coinType);
  let suinsName: string | undefined;
  let addressForReverse = detected.query;
  let coinType = detected.coinType;

  if (detected.kind === 'ens') {
    const forward = await handleEnsResolve(detected.query, env, fetchImpl);
    const result = assembleLookupResult({ detected, forward });
    return finalizeLookup(result, env, opts);
  }

  if (detected.kind === 'suins') {
    const resolved = await resolveSuinsForward(detected.query, fetchImpl);
    if (!resolved) throw new EnsHttpError(`Could not resolve ${detected.query}.`, 404);
    suinsName = detected.query;
    addressForReverse = resolved;
    coinType = 784;
  }

  let reverse;
  try {
    reverse = await handleEnsReverse(addressForReverse, env, fetchImpl, coinType);
  } catch (error) {
    if (detected.kind === 'suins' && error instanceof EnsHttpError && error.status === 404) {
      const result = assembleLookupResult({
        detected,
        suinsName,
        reverse: undefined,
        forward: { ok: true, name: suinsName ?? detected.query, suiAddress: addressForReverse, coinTypes: { btc: 0, eth: 60, sol: 501, sui: 784 } },
      });
      result.verified = false;
      result.source = 'suins';
      result.address = addressForReverse;
      result.suiAddress = addressForReverse;
      return finalizeLookup(result, env, opts);
    }
    throw error;
  }

  const forward = reverse.name && reverse.source !== 'suins'
    ? await handleEnsResolve(reverse.name, env, fetchImpl)
    : reverse.source === 'suins'
      ? { ok: true as const, name: reverse.name, suiAddress: reverse.address, coinTypes: { btc: 0, eth: 60, sol: 501, sui: 784 } }
      : await handleEnsResolve(reverse.name, env, fetchImpl);

  const result = assembleLookupResult({ detected, reverse, forward, suinsName });
  return finalizeLookup(result, env, opts);
}

async function finalizeLookup(
  result: EnsLookupResult,
  env: LookupEnv | undefined,
  opts: HandleEnsLookupOptions,
): Promise<EnsLookupResult & { attestation?: NautilusAttestedEnvelope<EnsLookupResult> }> {
  let attestation: NautilusAttestedEnvelope<EnsLookupResult> | undefined;
  const secret = env?.NAUTILUS_ENCLAVE_SECRET_KEY?.trim();
  result.attested = Boolean(secret);
  // Sign a shallow copy so later walrusBlobId metadata does not change the signed payload.
  if (secret) {
    attestation = signNautilusEnvelope({ ...result }, parseEnclaveSecretKey(secret), {
      intentScope: NAUTILUS_INTENT_SCOPE.AddressLookup,
      timestampMs: opts.now ?? Date.now(),
      pcr0Hex: env?.NAUTILUS_PCR0,
    });
  }
  if (opts.walrus) {
    const pinned = await pinLookupSnapshot(result, attestation, env, opts.network ?? 'testnet');
    result.walrusBlobId = pinned;
    if (attestation) attestation.walrusBlobId = pinned;
  }
  return attestation ? { ...result, attestation } : result;
}

export async function pinLookupSnapshot(
  result: EnsLookupResult,
  attestation: NautilusAttestedEnvelope | undefined,
  env?: Env,
  network: WalrusNetwork = 'testnet',
): Promise<string> {
  const body = new TextEncoder().encode(JSON.stringify({
    kind: 'brave-sui-usdc-ens-lookup',
    version: 1,
    result,
    attestation: attestation ?? null,
  }));
  const published = await proxyPublish(body, { network, epochs: '1' }, env ?? ({} as Env));
  const payload = published.payload as { ok?: boolean; blobId?: string; error?: string };
  if (published.status >= 400 || !payload.blobId) {
    throw new EnsHttpError(payload.error ?? 'Could not pin the lookup snapshot to Walrus.', published.status >= 400 ? published.status : 502);
  }
  return payload.blobId;
}

async function resolveSuinsForward(name: string, fetchImpl: typeof fetch): Promise<string | undefined> {
  const query = `query ($name: String!) { resolveSuinsAddress(domain: $name) }`;
  for (const url of [SUI_GRAPHQL.mainnet, SUI_GRAPHQL.testnet]) {
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ query, variables: { name } }),
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) continue;
      const body = (await response.json()) as { data?: { resolveSuinsAddress?: string | null } };
      const address = body.data?.resolveSuinsAddress?.trim();
      if (address) return address;
    } catch {
      /* optional */
    }
  }
  return undefined;
}
