export type SuiNetwork = 'mainnet' | 'testnet';

/** Canonical Circle USDC coin types on Sui. */
export const USDC_TYPES = {
  mainnet:
    '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC',
  testnet:
    '0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC',
} as const;

export const USDC_DECIMALS = 6;

/** PersonalVault package IDs. Env `VITE_VAULT_PACKAGE_ID` / `VITE_VAULT_PACKAGE_LATEST` override these. */
export const VAULT_PACKAGES: Record<SuiNetwork, { original?: string; latest?: string; upgradeCap?: string; digest?: string }> = {
  testnet: {
    original: '0xd101170585c7b0499365b55fbcad806365b86dcaee14692a9d704abd12bb454f',
    latest: '0xd101170585c7b0499365b55fbcad806365b86dcaee14692a9d704abd12bb454f',
    upgradeCap: '0x64e8d1f5e9959329e6fffc71b477ad45b1e10c862d869eef3cbf56b576a89a79',
    digest: '3AWjuZHS2n8wydpzQmixD4eMrXF6SbiqPJTndFwdtAzS',
  },
  mainnet: {},
};

export function vaultPackageFor(network: SuiNetwork): { original?: string; latest?: string; upgradeCap?: string; digest?: string } {
  const published = VAULT_PACKAGES[network];
  const original = envString('VITE_VAULT_PACKAGE_ID') ?? published.original;
  const latest = envString('VITE_VAULT_PACKAGE_LATEST') ?? published.latest ?? original;
  return { original, latest, upgradeCap: published.upgradeCap, digest: published.digest };
};


/** Protocol-level gasless USDC minimum: 0.01 USDC = 10_000 base units. */
export const MIN_USDC_BASE_UNITS = 10_000n;

/** Ika coordinator DWalletCap type used in production by passki. */
export const DWALLET_CAP_TYPE =
  '0xdd24c62739923fbf582f49ef190b4a007f981ca6eb209ca94f3a8eaf7c611317::coordinator_inner::DWalletCap';

/**
 * Mainnet-only Ika encryption-key table IDs, copied from passki
 * (`src/client/ika.ts`). Testnet DKG is not wired up.
 */
export const IKA_ENC_KEY = {
  id: '0x0a9c0b88a5c729378bce1a98a8c285f1dde26f89e53d07164dba8a059dc15587',
  epoch: 1,
  networkDKGOutputTableId:
    '0xaf474872701d540e9bd02bcac57e1708e8b735bbb8795905ac1a2a4f07e5bf1e',
  reconfigOutputTableId:
    '0x751cf7d555e3eac20d717422e75775b593a261e63f65687fb562a9387ae30ae8',
} as const;

/**
 * Domain-separated seed prefix for this extension. Distinct from passki's
 * `passki-ika-user-share-seed:v1` so the two products do not share encryption
 * keys. Existing on-chain DWalletCaps (including ones created in passki) are
 * still discovered by owner address and shown for receive / multi-chain UX.
 */
export const IKA_SEED_DOMAIN = 'brave-sui-usdc-ika-user-share-seed:v1';

export const IKA_SEED_MESSAGE =
  'Brave Sui USDC — IKA dWallet key derivation. Sign this message twice to confirm. This does not move funds.';

export const GRPC_URLS: Record<SuiNetwork, readonly string[]> = {
  mainnet: [
    'https://fullnode.mainnet.sui.io:443',
    'https://rpc-mainnet.suiscan.xyz:443',
  ],
  testnet: ['https://fullnode.testnet.sui.io:443'],
};

export const GQL_URLS: Record<SuiNetwork, string> = {
  mainnet: 'https://graphql.mainnet.sui.io/graphql',
  testnet: 'https://graphql.testnet.sui.io/graphql',
};

export const JSON_RPC_URLS: Record<SuiNetwork, string> = {
  mainnet: 'https://sui-rpc.publicnode.com',
  testnet: 'https://fullnode.testnet.sui.io:443',
};

export const EXPLORER_TX: Record<SuiNetwork, (digest: string) => string> = {
  mainnet: (d) => `https://suiscan.xyz/mainnet/tx/${d}`,
  testnet: (d) => `https://suiscan.xyz/testnet/tx/${d}`,
};

export const WALLET_NAME = 'Sui USDC';
export const WALLET_VERSION = '0.1.0';

export function envString(key: string): string | undefined {
  try {
    const value = (import.meta as ImportMeta & { env?: Record<string, string> }).env?.[key];
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  } catch {
    /* import.meta.env may be absent in some test contexts */
  }
  return undefined;
}

export function getDefaultNetwork(): SuiNetwork {
  return envString('VITE_SUI_NETWORK') === 'testnet' ? 'testnet' : 'mainnet';
}

export function useWaapStaging(): boolean {
  return envString('VITE_WAAP_STAGING') === 'true';
}

/** Live WaaP bridge on workers.dev. Override with VITE_WAAP_BRIDGE_URL or the popup (e.g. http://localhost:8787). */
export const DEFAULT_BRIDGE_URL = 'https://sui-usdc-worker.brandon-arbuthnot.workers.dev';

export function getConfiguredBridgeUrl(): string {
  return envString('VITE_WAAP_BRIDGE_URL') ?? DEFAULT_BRIDGE_URL;
}

export function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

/** HTTPS WaaP bridge origin. Empty only if explicitly disabled with "off". */
export function getBridgeUrl(override?: string): string | undefined {
  const raw = (override ?? getConfiguredBridgeUrl()).trim();
  if (!raw || raw === 'off') return undefined;
  return trimTrailingSlash(raw);
}

export function getSponsorUrl(bridgeUrl?: string): string | undefined {
  const explicit = envString('VITE_SPONSOR_URL');
  if (explicit) return explicit;
  const bridge = getBridgeUrl(bridgeUrl);
  return bridge ? `${bridge}/api/sponsor` : undefined;
}

export function getDenyListUrl(): string | undefined {
  return envString('VITE_CIRCLE_DENYLIST_URL');
}

export function getGrpcUrl(network: SuiNetwork): string {
  return envString('VITE_SUI_GRPC_URL') ?? GRPC_URLS[network][0];
}

export function usdcType(network: SuiNetwork): string {
  return USDC_TYPES[network];
}
