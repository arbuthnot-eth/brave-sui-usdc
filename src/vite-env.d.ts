/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_SUI_NETWORK?: string;
  readonly VITE_WAAP_STAGING?: string;
  readonly VITE_WAAP_BRIDGE_URL?: string;
  readonly VITE_SPONSOR_URL?: string;
  readonly VITE_CIRCLE_DENYLIST_URL?: string;
  readonly VITE_SUI_GRPC_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
