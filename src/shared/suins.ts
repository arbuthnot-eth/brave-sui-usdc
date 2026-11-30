import { SuinsClient } from '@mysten/suins';
import { getConfiguredBridgeUrl, type SuiNetwork } from './config';
import { isEnsName, resolveEnsSuiAddress } from './ens';
import { getSuiGraphqlClient, getSuiGrpcClient } from './sui-clients';
import { UsdcValidationError, looksLikeSuins, normalizeSuiAddress } from './usdc';

export async function resolveSuinsName(name: string, network: SuiNetwork): Promise<string> {
  const trimmed = name.trim().toLowerCase();
  if (!looksLikeSuins(trimmed)) {
    throw new UsdcValidationError('Enter a valid .sui name.');
  }

  try {
    const client = new SuinsClient({ client: getSuiGrpcClient(network), network });
    const record = await client.getNameRecord(trimmed);
    if (record?.targetAddress) {
      return normalizeSuiAddress(record.targetAddress);
    }
  } catch {
    /* Fall through to GraphQL. */
  }

  const gql = getSuiGraphqlClient(network);
  const result = await gql.query<{ resolveSuinsAddress?: string }>({
    query: `query ResolveSuins($name: String!) { resolveSuinsAddress(domain: $name) }`,
    variables: { name: trimmed },
  });
  const addr =
    (result as { data?: { resolveSuinsAddress?: string } }).data?.resolveSuinsAddress ??
    (result as { resolveSuinsAddress?: string }).resolveSuinsAddress;
  if (addr) return normalizeSuiAddress(addr);

  throw new UsdcValidationError(`Could not resolve ${trimmed}. Check the name and try again.`);
}

export async function resolveRecipient(
  input: string,
  network: SuiNetwork,
  opts?: { workerBaseUrl?: string },
): Promise<string> {
  const trimmed = input.trim();
  if (looksLikeSuins(trimmed)) {
    return resolveSuinsName(trimmed, network);
  }
  if (isEnsName(trimmed)) {
    const workerBaseUrl = opts?.workerBaseUrl ?? getConfiguredBridgeUrl();
    if (!workerBaseUrl) {
      throw new UsdcValidationError('Set the HTTPS Worker URL to resolve ENS names.');
    }
    try {
      return await resolveEnsSuiAddress(trimmed, workerBaseUrl);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new UsdcValidationError(message);
    }
  }
  return normalizeSuiAddress(trimmed);
}
