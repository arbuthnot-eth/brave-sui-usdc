import { getDefaultNetwork, type SuiNetwork } from '../shared/config';
import {
  OFFSCREEN_URL,
  ONBOARDING_PATH,
  type ExtRequest,
  type ExtResponse,
  type WalletSession,
} from '../shared/messages';
import { loadStoredSession, saveStoredSession, toWalletSession } from '../shared/session';
import { fetchUsdcBalance } from '../shared/wallet-ops';

const OFFSCREEN_REASON = 'IFRAME_SCRIPTING' as chrome.offscreen.Reason;
let offscreenPort: chrome.runtime.Port | null = null;
let creatingOffscreen: Promise<void> | null = null;
const pending = new Map<number, { resolve: (value: ExtResponse) => void; reject: (err: Error) => void }>();
let nextId = 1;

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'offscreen') return;
  offscreenPort = port;
  port.onMessage.addListener((msg: { id?: number } & ExtResponse) => {
    if (typeof msg.id !== 'number') return;
    const waiter = pending.get(msg.id);
    if (!waiter) return;
    pending.delete(msg.id);
    waiter.resolve(msg);
  });
  port.onDisconnect.addListener(() => {
    if (offscreenPort === port) offscreenPort = null;
    for (const [id, waiter] of pending) {
      waiter.reject(new Error('The WaaP session page closed. Open Sui USDC and try again.'));
      pending.delete(id);
    }
  });
});

async function hasOffscreen(): Promise<boolean> {
  const contexts = await chrome.runtime.getContexts?.({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
  });
  return Boolean(contexts && contexts.length > 0);
}

async function ensureOffscreen(): Promise<void> {
  if (await hasOffscreen()) return;
  if (creatingOffscreen) return creatingOffscreen;
  creatingOffscreen = (async () => {
    try {
      await chrome.offscreen.createDocument({
        url: OFFSCREEN_URL,
        reasons: [OFFSCREEN_REASON],
        justification: 'Keep the WaaP social-login iframe alive so Sui transactions can be signed without exposing keys.',
      });
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (!text.toLowerCase().includes('already')) throw error;
    }
    const started = Date.now();
    while (!offscreenPort && Date.now() - started < 8000) {
      await new Promise((r) => setTimeout(r, 50));
    }
  })().finally(() => {
    creatingOffscreen = null;
  });
  return creatingOffscreen;
}

function sendToOffscreen(request: ExtRequest, timeoutMs = 180_000): Promise<ExtResponse> {
  return new Promise((resolve, reject) => {
    if (!offscreenPort) {
      reject(new Error('WaaP is not ready. Open Sui USDC and sign in.'));
      return;
    }
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('The request timed out. Check the WaaP login window and try again.'));
    }, timeoutMs);
    pending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    });
    offscreenPort.postMessage({ id, request });
  });
}

async function openOnboarding(query = ''): Promise<void> {
  const url = chrome.runtime.getURL(ONBOARDING_PATH) + query;
  const tabs = await chrome.tabs.query({ url: chrome.runtime.getURL(ONBOARDING_PATH) + '*' });
  if (tabs[0]?.id) {
    await chrome.tabs.update(tabs[0].id, { active: true, url: query ? url : undefined });
    if (tabs[0].windowId) await chrome.windows.update(tabs[0].windowId, { focused: true });
    return;
  }
  await chrome.tabs.create({ url, active: true });
}

async function localSession(): Promise<WalletSession> {
  const stored = await loadStoredSession();
  let units: bigint | undefined;
  if (stored.account?.address) {
    try {
      units = (await fetchUsdcBalance(stored.account.address, stored.network ?? getDefaultNetwork())).units;
    } catch {
      units = undefined;
    }
  }
  return toWalletSession(stored, { waapReady: Boolean(offscreenPort), usdcBalanceUnits: units });
}

const OFFSCREEN_TYPES = new Set<ExtRequest['type']>([
  'CONNECT_WAAP',
  'DISCONNECT',
  'SEND_USDC',
  'PROVISION_IKA',
  'DAPP_SIGN_TRANSACTION',
  'DAPP_SIGN_AND_EXECUTE',
  'DAPP_SIGN_PERSONAL_MESSAGE',
  'PING',
]);

async function handle(request: ExtRequest, sender?: chrome.runtime.MessageSender): Promise<unknown> {
  switch (request.type) {
    case 'OPEN_ONBOARDING':
      await openOnboarding();
      return { opened: true };
    case 'OPEN_SIDEPANEL': {
      const windowId = sender?.tab?.windowId ?? (await chrome.windows.getCurrent()).id;
      if (windowId && chrome.sidePanel?.open) {
        await chrome.sidePanel.open({ windowId });
      }
      return { opened: true };
    }
    case 'GET_SESSION':
    case 'REFRESH_BALANCE':
      return localSession();
    case 'SET_NETWORK': {
      await saveStoredSession({ network: request.network as SuiNetwork });
      return localSession();
    }
    case 'GET_IKA_STATUS': {
      await ensureOffscreen();
      const res = await sendToOffscreen(request);
      if (!res.ok) throw new Error(res.error);
      return res.data;
    }
    case 'RESOLVE_SUINS': {
      await ensureOffscreen();
      const res = await sendToOffscreen(request);
      if (!res.ok) throw new Error(res.error);
      return res.data;
    }
    case 'CONNECT_WAAP': {
      // OAuth must run in a visible tab. If this message is not from the
      // onboarding page, open it and let that page drive WaaP.
      const fromOnboarding = sender?.url?.includes(ONBOARDING_PATH);
      if (!fromOnboarding) {
        await openOnboarding('?connect=1');
        return localSession();
      }
      await ensureOffscreen();
      const res = await sendToOffscreen(request);
      if (!res.ok) throw new Error(res.error);
      return res.data;
    }
    case 'DAPP_CONNECT': {
      const stored = await loadStoredSession();
      if (!stored.account?.address) {
        await openOnboarding('?connect=1');
        throw new Error('Open Sui USDC and sign in first.');
      }
      return { accounts: stored.account.accounts ?? [stored.account.address], address: stored.account.address };
    }
    case 'DAPP_DISCONNECT':
      return { ok: true };
    default: {
      if (OFFSCREEN_TYPES.has(request.type)) {
        await ensureOffscreen();
        const res = await sendToOffscreen(request);
        if (!res.ok) throw new Error(res.error);
        return res.data;
      }
      throw new Error(`Unsupported request: ${request.type}`);
    }
  }
}

chrome.runtime.onMessage.addListener((message: ExtRequest, sender, sendResponse) => {
  handle(message, sender)
    .then((data) => sendResponse({ ok: true, data } satisfies ExtResponse))
    .catch((error: unknown) => {
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      } satisfies ExtResponse);
    });
  return true;
});

chrome.runtime.onInstalled.addListener(() => {
  void chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: false });
  void ensureOffscreen().catch((error) => console.warn('[sui-usdc] offscreen init:', error));
});

chrome.runtime.onStartup.addListener(() => {
  void ensureOffscreen().catch((error) => console.warn('[sui-usdc] offscreen init:', error));
});
