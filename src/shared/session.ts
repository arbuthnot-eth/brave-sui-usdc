import type { AuthMethod } from './auth';
import type { SuiNetwork } from './config';
import { getDefaultNetwork } from './config';
import type { EnsMultichainRecords } from './ens';
import type { IkaStatus, SessionAccount, WalletSession } from './messages';

const SESSION_KEY = 'sui-usdc:session';
const NETWORK_KEY = 'sui-usdc:network';

export interface StoredSession {
  account?: SessionAccount;
  network?: SuiNetwork;
  ika?: IkaStatus;
  connectedAt?: number;
  authMethod?: AuthMethod;
  ensName?: string;
  suinsName?: string;
  ensRecords?: EnsMultichainRecords;
  solanaAddress?: string;
}

export async function loadStoredSession(): Promise<StoredSession> {
  const result = await chrome.storage.local.get([SESSION_KEY, NETWORK_KEY]);
  const stored = (result[SESSION_KEY] ?? {}) as StoredSession;
  const network = (result[NETWORK_KEY] as SuiNetwork | undefined) ?? stored.network ?? getDefaultNetwork();
  return { ...stored, network };
}

export async function saveStoredSession(update: Partial<StoredSession>): Promise<StoredSession> {
  const current = await loadStoredSession();
  const next: StoredSession = { ...current, ...update };
  await chrome.storage.local.set({
    [SESSION_KEY]: next,
    [NETWORK_KEY]: next.network ?? getDefaultNetwork(),
  });
  return next;
}

export async function clearStoredSession(): Promise<void> {
  const network = (await loadStoredSession()).network ?? getDefaultNetwork();
  await chrome.storage.local.set({
    [SESSION_KEY]: { network },
    [NETWORK_KEY]: network,
  });
}

export async function setStoredNetwork(network: SuiNetwork): Promise<void> {
  await saveStoredSession({ network });
}

export function toWalletSession(
  stored: StoredSession,
  extras: { waapReady: boolean; usdcBalanceUnits?: bigint },
): WalletSession {
  const units = extras.usdcBalanceUnits;
  const authMethod = stored.authMethod ?? stored.account?.authMethod;
  return {
    connected: Boolean(stored.account?.address),
    account: stored.account,
    network: stored.network ?? getDefaultNetwork(),
    usdcBalance: units !== undefined ? units.toString() : undefined,
    usdcBalanceUnits: units !== undefined ? units.toString() : undefined,
    ika: stored.ika,
    waapReady: extras.waapReady,
    authMethod,
    ensName: stored.ensName ?? stored.account?.ensName,
    suinsName: stored.suinsName ?? stored.account?.suinsName,
    ensRecords: stored.ensRecords,
    solanaAddress: stored.solanaAddress ?? stored.account?.solanaAddress,
  };
}
