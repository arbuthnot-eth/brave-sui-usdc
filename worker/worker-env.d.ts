interface Env {
  ASSETS?: Fetcher;
  AGENT_STORE?: KVNamespace;
  AGENT_STORE_KEY?: string;
  SPONSOR_PRIVATE_KEY?: string;
  SPONSOR_GAS_BUDGET_CAP_MIST?: string;
  SPONSOR_ENABLE_DKG?: string;
  IKA_ALLOWED_PACKAGES?: string;
  SUI_GRPC_URL_MAINNET?: string;
  SUI_GRPC_URL_TESTNET?: string;
  EXTRA_BRIDGE_ORIGINS?: string;
  WALRUS_NETWORK?: string;
  WALRUS_PUBLISHER_URL?: string;
  WALRUS_AGGREGATOR_URL?: string;
  WALRUS_ALLOW_MAINNET?: string;
  MEMORY_ENCRYPTION_KEY?: string;
  MEMWAL_ACCOUNT_ID?: string;
  MEMWAL_PRIVATE_KEY?: string;
  MEMWAL_SERVER_URL?: string;
  MEMWAL_NAMESPACE?: string;
  MEMWAL_NETWORK?: string;
  VAULT_PACKAGE_ID?: string;
  VAULT_PACKAGE_LATEST?: string;
  ETH_RPC_URL?: string;
  ENS_UNIVERSAL_RESOLVER?: string;
  NAUTILUS_ENCLAVE_SECRET_KEY?: string;
  NAUTILUS_PCR0?: string;
  AI?: { run: (model: string, input: unknown) => Promise<unknown> };
  OPENROUTER_API_KEY?: string;
  STRAWMAN_AGENTS?: DurableObjectNamespace;
  SHIELD_DIRECTOR?: DurableObjectNamespace;
  X402_PAY_TO?: string;
  ATLAS_DISABLED_FLAGS?: string;
}

