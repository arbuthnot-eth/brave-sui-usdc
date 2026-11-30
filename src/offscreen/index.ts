import type { ExtRequest, ExtResponse, IkaStatus } from '../shared/messages';
import { getDefaultNetwork } from '../shared/config';
import { curveFromName, getCrossChainStatus, provisionDWallet } from '../shared/ika';
import { clearStoredSession, loadStoredSession, saveStoredSession, toWalletSession } from '../shared/session';
import { handleEnsWalletRequest } from '../shared/alias-profile';
import { initWaapWallet, type WaapWalletHandle } from '../shared/waap';
import { fetchUsdcBalance, sendUsdc } from '../shared/wallet-ops';

let waap: WaapWalletHandle | null = null;
let initializing: Promise<WaapWalletHandle> | null = null;
let lastBalance: bigint | undefined;
const port = chrome.runtime.connect({ name: 'offscreen' });

async function ensureWaap(): Promise<WaapWalletHandle> {
  if (waap) return waap;
  if (!initializing) {
    initializing = initWaapWallet()
      .then((handle) => {
        waap = handle;
        return handle;
      })
      .finally(() => {
        initializing = null;
      });
  }
  return initializing;
}

async function sessionFromState() {
  const stored = await loadStoredSession();
  let units = lastBalance;
  if (stored.account?.address && units === undefined) {
    try {
      units = (await fetchUsdcBalance(stored.account.address, stored.network ?? getDefaultNetwork())).units;
      lastBalance = units;
    } catch {
      units = undefined;
    }
  }
  return toWalletSession(stored, { waapReady: Boolean(waap), usdcBalanceUnits: units });
}

async function handle(request: ExtRequest): Promise<unknown> {
  switch (request.type) {
    case 'PING':
      return { ready: true, waap: Boolean(waap) };
    case 'GET_SESSION':
      return sessionFromState();
    case 'SET_NETWORK': {
      lastBalance = undefined;
      await saveStoredSession({ network: request.network });
      return sessionFromState();
    }
    case 'CONNECT_WAAP': {
      const handle = await ensureWaap();
      const accounts = await handle.connect();
      const primary = accounts[0];
      await saveStoredSession({
        account: {
          address: primary.address,
          label: primary.label,
          accounts: accounts.map((a) => a.address),
        },
        connectedAt: Date.now(),
      });
      const stored = await loadStoredSession();
      try {
        const ika = await getCrossChainStatus(primary.address, stored.network ?? getDefaultNetwork());
        await saveStoredSession({ ika });
      } catch {
        /* Ika is optional at login */
      }
      lastBalance = undefined;
      return sessionFromState();
    }
    case 'DISCONNECT': {
      try {
        if (waap) await waap.disconnect();
      } catch {
        /* ignore */
      }
      waap = null;
      lastBalance = undefined;
      await clearStoredSession();
      return sessionFromState();
    }
    case 'REFRESH_BALANCE': {
      const stored = await loadStoredSession();
      if (!stored.account?.address) throw new Error('Sign in to see your USDC balance.');
      const { units } = await fetchUsdcBalance(stored.account.address, stored.network ?? getDefaultNetwork());
      lastBalance = units;
      return sessionFromState();
    }
    case 'RESOLVE_SUINS':
    case 'RESOLVE_RECIPIENT':
    case 'RESOLVE_ENS':
    case 'RESOLVE_OWN_ALIAS':
    case 'LINK_ENS_NAME':
    case 'PREPARE_ENS_SYNC':
      return handleEnsWalletRequest(request);
    case 'SEND_USDC': {
      const handle = await ensureWaap();
      const stored = await loadStoredSession();
      const sender = stored.account?.address;
      if (!sender) throw new Error('Sign in before sending USDC.');
      const result = await sendUsdc({
        network: stored.network ?? getDefaultNetwork(),
        sender,
        recipientInput: request.recipient,
        amount: request.amount,
        signAndExecute: (bytes) => handle.signAndExecuteTransaction(bytes),
        signTransaction: (bytes) => handle.signTransaction(bytes),
      });
      lastBalance = undefined;
      return result;
    }
    case 'GET_IKA_STATUS': {
      const stored = await loadStoredSession();
      if (!stored.account?.address) throw new Error('Sign in first.');
      const ika = await getCrossChainStatus(stored.account.address, stored.network ?? getDefaultNetwork(), {
        ensName: stored.ensName ?? stored.account.ensName,
        suinsName: stored.suinsName ?? stored.account.suinsName,
      });
      await saveStoredSession({ ika });
      return ika;
    }
    case 'PROVISION_IKA': {
      const handle = await ensureWaap();
      const stored = await loadStoredSession();
      const address = stored.account?.address;
      if (!address) throw new Error('Sign in first.');
      const ika: IkaStatus = await provisionDWallet(address, stored.network ?? getDefaultNetwork(), {
        requestedCurve: curveFromName(request.curve ?? 'secp256k1'),
        alias: { ensName: stored.ensName ?? stored.account?.ensName, suinsName: stored.suinsName ?? stored.account?.suinsName },
        signTransaction: (bytes) => handle.signTransaction(bytes),
        signAndExecuteTransaction: (bytes) => handle.signAndExecuteTransaction(bytes),
        signPersonalMessage: (message) => handle.signPersonalMessage(message),
      });
      await saveStoredSession({ ika });
      return ika;
    }
    case 'DAPP_SIGN_TRANSACTION': {
      const handle = await ensureWaap();
      const bytes = Uint8Array.from(atob(request.transactionBlock), (c) => c.charCodeAt(0));
      return handle.signTransaction(bytes);
    }
    case 'DAPP_SIGN_AND_EXECUTE': {
      const handle = await ensureWaap();
      const bytes = Uint8Array.from(atob(request.transactionBlock), (c) => c.charCodeAt(0));
      return handle.signAndExecuteTransaction(bytes);
    }
    case 'DAPP_SIGN_PERSONAL_MESSAGE': {
      const handle = await ensureWaap();
      const bytes = Uint8Array.from(atob(request.message), (c) => c.charCodeAt(0));
      return handle.signPersonalMessage(bytes);
    }
    default:
      throw new Error(`Offscreen cannot handle ${request.type}.`);
  }
}

port.onMessage.addListener((message: { id: number; request: ExtRequest }) => {
  handle(message.request)
    .then((data) => {
      const response: ExtResponse & { id: number } = { id: message.id, ok: true, data };
      port.postMessage(response);
    })
    .catch((error: unknown) => {
      const response: ExtResponse & { id: number } = {
        id: message.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
      port.postMessage(response);
    });
});

void ensureWaap().catch((error) => {
  console.warn('[sui-usdc] WaaP init deferred:', error);
});
