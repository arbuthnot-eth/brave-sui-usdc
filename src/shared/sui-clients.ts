import { SuiGrpcClient } from '@mysten/sui/grpc';
import { SuiGraphQLClient } from '@mysten/sui/graphql';
import { getGrpcUrl, GQL_URLS, GRPC_URLS, type SuiNetwork } from './config';

const grpcCache = new Map<string, SuiGrpcClient>();
const gqlCache = new Map<string, SuiGraphQLClient>();

export function getSuiGrpcClient(network: SuiNetwork, baseUrl?: string): SuiGrpcClient {
  const url = baseUrl ?? getGrpcUrl(network);
  const key = `${network}:${url}`;
  let client = grpcCache.get(key);
  if (!client) {
    client = new SuiGrpcClient({ network, baseUrl: url });
    grpcCache.set(key, client);
  }
  return client;
}

export function getSuiGraphqlClient(network: SuiNetwork): SuiGraphQLClient {
  const url = GQL_URLS[network];
  let client = gqlCache.get(url);
  if (!client) {
    client = new SuiGraphQLClient({ url, network });
    gqlCache.set(url, client);
  }
  return client;
}

export function grpcBackends(network: SuiNetwork): readonly string[] {
  const primary = getGrpcUrl(network);
  const rest = GRPC_URLS[network].filter((u) => u !== primary);
  return [primary, ...rest];
}

export function resetSuiClients(): void {
  grpcCache.clear();
  gqlCache.clear();
}
