/**
 * Multichain MVR contract resolution.
 *
 * `@org/pkg` (and `@org/pkg/N`) is resolved against the official Mysten
 * Move Registry REST API. ENS names (`pkg.org.eth`, `vitalik.eth`) are
 * resolved through the live ENS Universal Resolver for coin types 784,
 * 60, ENSIP-11 L2s, 501, 0, and `mvr.*` text records.
 */
import { isEnsName, normalizeEnsName } from '../../src/shared/ens';
import { EnsHttpError, handleEnsContractRegistry, type EnsContractRegistry } from './ens';

export const MVR_MAINNET_URL = 'https://mainnet.mvr.mystenlabs.com';
export const MVR_TESTNET_URL = 'https://testnet.mvr.mystenlabs.com';

export type MvrNetwork = 'mainnet' | 'testnet';

const MVR_NAME_RE = /^@[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9_-]*(?:\/\d+)?$/i;

export class MvrHttpError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'MvrHttpError';
    this.status = status;
  }
}

export function isMvrName(value: string): boolean {
  return MVR_NAME_RE.test(value.trim());
}

export function parseMvrNetwork(value: string | null | undefined): MvrNetwork {
  const raw = (value ?? 'mainnet').trim().toLowerCase();
  if (raw === 'testnet') return 'testnet';
  return 'mainnet';
}

export function mvrEndpoint(network: MvrNetwork): string {
  return network === 'testnet' ? MVR_TESTNET_URL : MVR_MAINNET_URL;
}

export interface MvrPackageResolution {
  name: string;
  packageId: string;
  source: 'mystenlabs';
  endpoint: string;
  network: MvrNetwork;
}

export interface MvrResolveResult {
  ok: true;
  query: string;
  kind: 'mvr' | 'ens' | 'hybrid';
  network: MvrNetwork;
  mvr: MvrPackageResolution | null;
  ens: EnsContractRegistry | null;
}

export async function handleMvrResolve(
  queryInput: string,
  network: MvrNetwork = 'mainnet',
  env?: Env,
  fetchImpl: typeof fetch = fetch,
): Promise<MvrResolveResult> {
  const query = queryInput.trim();
  if (!query) throw new MvrHttpError('Missing q. Use @org/pkg or an ENS name such as pkg.org.eth.', 400);

  const wantsMvr = isMvrName(query);
  let ensName: string | undefined;
  if (!wantsMvr) {
    try {
      const normalized = normalizeEnsName(query);
      if (isEnsName(normalized)) ensName = normalized;
    } catch {
      /* not an ENS name */
    }
  }
  if (!wantsMvr && !ensName) {
    throw new MvrHttpError(
      'Enter an MVR name (@org/pkg or @org/pkg/N) or an ENS name (pkg.org.eth).',
      400,
    );
  }

  let mvr: MvrPackageResolution | null = null;
  let mvrError: string | undefined;
  if (wantsMvr) {
    try {
      mvr = await resolveMvrPackage(query, network, fetchImpl);
    } catch (error) {
      mvrError = error instanceof Error ? error.message : 'MVR resolution failed.';
      if (error instanceof MvrHttpError && error.status >= 400 && error.status < 500 && !ensName) {
        throw error;
      }
    }
  }

  let ens: EnsContractRegistry | null = null;
  let ensError: string | undefined;
  if (ensName) {
    try {
      ens = await handleEnsContractRegistry(ensName, env, fetchImpl);
    } catch (error) {
      ensError = error instanceof Error ? error.message : 'ENS resolution failed.';
      if (error instanceof EnsHttpError && error.status >= 400 && error.status < 500 && !wantsMvr) {
        throw new MvrHttpError(error.message, error.status);
      }
    }
  }

  if (!mvr && !ens) {
    throw new MvrHttpError(mvrError || ensError || `Could not resolve ${query}.`, 404);
  }

  const kind: MvrResolveResult['kind'] = mvr && ens ? 'hybrid' : mvr ? 'mvr' : 'ens';
  return { ok: true, query: ensName ?? query, kind, network, mvr, ens };
}

async function resolveMvrPackage(
  name: string,
  network: MvrNetwork,
  fetchImpl: typeof fetch,
): Promise<MvrPackageResolution> {
  const endpoint = mvrEndpoint(network);
  const url = `${endpoint}/v1/resolution/bulk`;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ names: [name] }),
    });
  } catch (error) {
    throw new MvrHttpError(
      `MVR endpoint unreachable (${endpoint}): ${error instanceof Error ? error.message : String(error)}`,
      502,
    );
  }

  if (!response.ok) {
    let detail = `HTTP ${response.status}`;
    try {
      const body = await response.json() as { message?: string };
      if (body?.message) detail = body.message;
    } catch {
      /* ignore */
    }
    throw new MvrHttpError(`MVR resolution failed for ${name}: ${detail}`, response.status >= 500 ? 502 : 404);
  }

  const body = await response.json() as {
    resolution?: Record<string, { package_id?: string } | undefined>;
  };
  const packageId = body.resolution?.[name]?.package_id?.trim();
  if (!packageId) {
    throw new MvrHttpError(`No package id registered for ${name} on ${network}.`, 404);
  }
  return { name, packageId, source: 'mystenlabs', endpoint, network };
}
