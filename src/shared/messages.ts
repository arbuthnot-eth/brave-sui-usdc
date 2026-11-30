import type { AuthMethod } from './auth';
import type { SuiNetwork } from './config';
import type { EnsMultichainRecords } from './ens';

export const OFFSCREEN_URL = 'pages/offscreen.html';
export const ONBOARDING_PATH = 'pages/onboarding.html';
export const SIDEPANEL_PATH = 'pages/sidepanel.html';

export type IkaCurveName = 'secp256k1' | 'ed25519';

export interface SessionAccount {
  address: string;
  label?: string;
  accounts?: string[];
  authMethod?: AuthMethod;
  passkeyPublicKeyB64?: string;
  passkeyCredentialIdB64?: string;
  walletName?: string;
  ensName?: string;
  suinsName?: string;
  solanaAddress?: string;
}

export interface IkaStatus {
  hasDWallet: boolean;
  dwalletCount: number;
  dwalletId?: string;
  dwalletCaps: string[];
  btcAddress?: string;
  ethAddress?: string;
  solAddress?: string;
  addresses: Array<{ chain: string; name: string; address: string }>;
  network: 'mainnet' | 'testnet';
  readyToSign: boolean;
  note?: string;
  /** Sui address that owns the DWalletCap / signs Ika DKG. */
  ownerAddress?: string;
  /** Display form of the Sui alias (.eth, .sui, or the address). */
  ownerAlias?: string;
}

export interface WalletSession {
  connected: boolean;
  account?: SessionAccount;
  network: SuiNetwork;
  usdcBalance?: string;
  usdcBalanceUnits?: string;
  ika?: IkaStatus;
  waapReady: boolean;
  bridgeUrl?: string;
  bridgeConnected?: boolean;
  authMethod?: AuthMethod;
  ensName?: string;
  suinsName?: string;
  ensRecords?: EnsMultichainRecords;
  solanaAddress?: string;
}

export interface SendResult {
  digest: string;
  explorerUrl: string;
  gasless: boolean;
  sponsored?: boolean;
}

export type ExtRequest =
  | { type: 'PING' }
  | { type: 'GET_CREATOR_DISCOVERY' }
  | { type: 'GET_SESSION' }
  | { type: 'SET_NETWORK'; network: SuiNetwork }
  | { type: 'CONNECT_WAAP' }
  | { type: 'CONNECT_PASSKEY'; action?: 'create' | 'signin' }
  | { type: 'CONNECT_BRAVE_WALLET' }
  | { type: 'CONNECT_BRAVE_SOLANA' }
  | { type: 'DISCONNECT' }
  | { type: 'REFRESH_BALANCE' }
  | { type: 'RESOLVE_SUINS'; name: string }
  | { type: 'RESOLVE_RECIPIENT'; input: string }
  | { type: 'RESOLVE_ENS'; name: string }
  | { type: 'RESOLVE_OWN_ALIAS' }
  | { type: 'LINK_ENS_NAME'; name: string | null }
  | { type: 'PREPARE_ENS_SYNC' }
  | { type: 'SEND_USDC'; recipient: string; amount: string }
  | { type: 'GET_IKA_STATUS' }
  | { type: 'GET_GAS_TANK' }
  | { type: 'CONFIGURE_GAS_TANK'; monthlyBudgetUsdcUnits: string; suiBps?: number; ikaBps?: number; presignTarget?: number }
  | { type: 'TANK_TOPUP_QUOTE'; usdcUnits?: string }
  | { type: 'APPLY_TANK_TOPUP'; usdcUnits?: string }
  | { type: 'LINK_TANK_ALIAS'; kind: 'sui' | 'ens' | 'suins' | 'agent'; id: string; label?: string; spendCapUsdcUnits?: string }
  | { type: 'LOOKUP_ADDRESS'; address: string; coinType?: number | string; walrus?: boolean }
  | { type: 'SWARM_FANOUT'; agentCapIds: string[]; tasks: Array<{ type: 'address_lookup' | 'tank_quote' | 'walrus_snapshot_verify'; address?: string; coinType?: number | string; usdcUnits?: string; walrusBlobId?: string }>; pinWalrus?: boolean; owner?: string }
  | { type: 'PROVISION_IKA'; curve?: IkaCurveName }
  | { type: 'OPEN_ONBOARDING' }
  | { type: 'OPEN_SIDEPANEL' }
  | { type: 'SET_BRIDGE_URL'; url: string }
  | { type: 'DAPP_CONNECT' }
  | { type: 'DAPP_DISCONNECT' }
  | { type: 'DAPP_SIGN_TRANSACTION'; transactionBlock: string; account?: string }
  | { type: 'DAPP_SIGN_AND_EXECUTE'; transactionBlock: string; account?: string }
  | { type: 'DAPP_SIGN_PERSONAL_MESSAGE'; message: string; account?: string };

export type ExtResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: string };

export const CHANNEL_INPAGE = 'sui-usdc:inpage';
export const CHANNEL_CONTENT = 'sui-usdc:content';
