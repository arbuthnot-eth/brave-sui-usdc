interface Env {
  ASSETS?: Fetcher;
  SPONSOR_PRIVATE_KEY?: string;
  SPONSOR_GAS_BUDGET_CAP_MIST?: string;
  SPONSOR_ENABLE_DKG?: string;
  IKA_ALLOWED_PACKAGES?: string;
  SUI_GRPC_URL_MAINNET?: string;
  SUI_GRPC_URL_TESTNET?: string;
  EXTRA_BRIDGE_ORIGINS?: string;
}
