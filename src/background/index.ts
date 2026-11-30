import { normalizeAuthMethod, publicAuthRecord } from '../shared/auth';
import { getBridgeUrl, getDefaultNetwork, useWaapStaging, type SuiNetwork } from '../shared/config';
import { base64ToBytes, bytesToBase64 } from '../shared/encoding';
import { executeSignedTransaction } from '../shared/execute';
import {
  OFFSCREEN_URL,
  ONBOARDING_PATH,
  type ExtRequest,
  type ExtResponse,
  type WalletSession,
} from '../shared/messages';
import {
  assertFreshBridgeState,
  consumeBridgeState,
  generateBridgeState,
  isAllowedBridgeOrigin,
  isValidExtensionId,
  type StoredBridgeState,
} from '../shared/bridge-auth';
import { handleEnsWalletRequest } from '../shared/alias-profile';
import { loadStoredSession, saveStoredSession, toWalletSession } from '../shared/session';
import { fetchUsdcBalance } from '../shared/wallet-ops';
import { creatorDiscoveryFromSnapshot, pickActiveHttpTab, type CreatorDiscovery } from '../shared/creatorDiscovery';

const OFFSCREEN_REASON = 'IFRAME_SCRIPTING' as chrome.offscreen.Reason;
const BRIDGE_URL_KEY = 'sui-usdc:bridgeUrl';
const BRIDGE_STATE_KEY = 'sui-usdc:bridgeState';
const EXTRA_ORIGINS_KEY = 'sui-usdc:bridgeExtraOrigins';

let offscreenPort: chrome.runtime.Port | null = null;
let creatingOffscreen: Promise<void> | null = null;
const pendingOffscreen = new Map<number, { resolve: (value: ExtResponse) => void; reject: (err: Error) => void }>();
let nextOffscreenId = 1;

let bridgePort: chrome.runtime.Port | null = null;
const pendingBridge = new Map<string, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();
let helloWaiter: { resolve: (accounts: { address: string; label?: string }[]) => void; reject: (err: Error) => void } | null = null;

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'offscreen') return;
  offscreenPort = port;
  port.onMessage.addListener((msg: { id?: number } & ExtResponse) => {
    if (typeof msg.id !== 'number') return;
    const waiter = pendingOffscreen.get(msg.id);
    if (!waiter) return;
    pendingOffscreen.delete(msg.id);
    waiter.resolve(msg);
  });
  port.onDisconnect.addListener(() => {
    if (offscreenPort === port) offscreenPort = null;
    for (const [id, waiter] of pendingOffscreen) {
      waiter.reject(new Error('The WaaP session page closed. Open Sui USDC and try again.'));
      pendingOffscreen.delete(id);
    }
  });
});

async function runtimeBridgeUrl(): Promise<string | undefined> {
  const stored = await chrome.storage.local.get(BRIDGE_URL_KEY);
  const override = stored[BRIDGE_URL_KEY];
  return getBridgeUrl(typeof override === 'string' ? override : undefined);
}

async function extraOrigins(): Promise<string[]> {
  const stored = await chrome.storage.local.get(EXTRA_ORIGINS_KEY);
  const extra = stored[EXTRA_ORIGINS_KEY];
  const list = Array.isArray(extra) ? extra.filter((x) => typeof x === 'string') : [];
  const bridge = await runtimeBridgeUrl();
  if (bridge) list.push(bridge);
  return list;
}

async function hasOffscreen(): Promise<boolean> {
  const contexts = await chrome.runtime.getContexts?.({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
  });
  return Boolean(contexts && contexts.length > 0);
}

async function closeOffscreen(): Promise<void> {
  try {
    if (await hasOffscreen()) await chrome.offscreen.closeDocument();
  } catch {
    /* already closed */
  }
  offscreenPort = null;
}

async function ensureOffscreen(): Promise<void> {
  // Never mount WaaP in the offscreen document when the HTTPS bridge is on.
  // A second iframe + message listener is what collided with onboarding, and
  // chrome-extension:// parents cannot complete WalletMessageManager.pingIframe().
  if (await runtimeBridgeUrl()) {
    await closeOffscreen();
    throw new Error('WaaP runs on the HTTPS bridge, not in the extension offscreen page.');
  }
  if (await hasOffscreen()) return;
  if (creatingOffscreen) return creatingOffscreen;
  creatingOffscreen = (async () => {
    try {
      await chrome.offscreen.createDocument({
        url: OFFSCREEN_URL,
        reasons: [OFFSCREEN_REASON],
        justification: 'Legacy WaaP iframe host when the HTTPS bridge is disabled.',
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
    const id = nextOffscreenId++;
    const timer = setTimeout(() => {
      pendingOffscreen.delete(id);
      reject(new Error('The request timed out. Check the WaaP login window and try again.'));
    }, timeoutMs);
    pendingOffscreen.set(id, {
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

function sendToBridge(message: Record<string, unknown>, timeoutMs = 180_000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (!bridgePort) {
      reject(new Error('The auth bridge tab is not connected. Sign in again.'));
      return;
    }
    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => {
      pendingBridge.delete(requestId);
      reject(new Error('The auth bridge request timed out. Check the HTTPS tab and try again.'));
    }, timeoutMs);
    pendingBridge.set(requestId, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    });
    bridgePort.postMessage({ ...message, requestId });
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

async function openBridgeTab(action: string, extras: Record<string, string | undefined> = {}): Promise<void> {
  const base = await runtimeBridgeUrl();
  if (!base) throw new Error('No auth bridge URL is configured.');
  const state = generateBridgeState();
  const nonce: StoredBridgeState = { state, createdAt: Date.now() };
  await chrome.storage.local.set({ [BRIDGE_STATE_KEY]: nonce });
  const extId = chrome.runtime.id;
  if (!isValidExtensionId(extId)) {
    // Brave still uses a 32-char id; don't block unpacked-dev IDs that may differ.
    console.warn('[sui-usdc] unexpected extension id shape', extId);
  }
  const session = await loadStoredSession();
  const query = new URLSearchParams({
    extId,
    state,
    action,
    network: session.network ?? getDefaultNetwork(),
  });
  if (useWaapStaging()) query.set('staging', 'true');
  const method = extras.method ?? session.authMethod ?? session.account?.authMethod;
  if (method) query.set('method', method);
  const pub = extras.passkeyPublicKeyB64 ?? session.account?.passkeyPublicKeyB64;
  if (pub) query.set('passkeyPublicKeyB64', pub);
  const cred = extras.passkeyCredentialIdB64 ?? session.account?.passkeyCredentialIdB64;
  if (cred) query.set('passkeyCredentialIdB64', cred);
  for (const [key, value] of Object.entries(extras)) {
    if (value && !query.has(key)) query.set(key, value);
  }
  const path = action === 'waap' ? 'waap-bridge' : 'auth-bridge';
  const href = `${base.replace(/\/$/, '')}/${path}?${query.toString()}`;
  const pattern = `${base.replace(/\/$/, '')}/*`;
  const existing = await chrome.tabs.query({ url: pattern });
  if (existing[0]?.id) {
    await chrome.tabs.update(existing[0].id, { active: true, url: href });
    if (existing[0].windowId) await chrome.windows.update(existing[0].windowId, { focused: true });
    return;
  }
  await chrome.tabs.create({ url: href, active: true });
}

function waitForHello(timeoutMs = 180_000): Promise<{ address: string; label?: string }[]> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (helloWaiter?.reject === reject) helloWaiter = null;
      reject(new Error('Timed out waiting for sign-in on the HTTPS bridge tab.'));
    }, timeoutMs);
    helloWaiter = {
      resolve: (accounts) => {
        clearTimeout(timer);
        helloWaiter = null;
        resolve(accounts);
      },
      reject: (err) => {
        clearTimeout(timer);
        helloWaiter = null;
        reject(err);
      },
    };
  });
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
  const session = toWalletSession(stored, {
    waapReady: Boolean(bridgePort) || Boolean(offscreenPort),
    usdcBalanceUnits: units,
  });
  session.bridgeUrl = await runtimeBridgeUrl();
  session.bridgeConnected = Boolean(bridgePort);
  return session;
}



async function handleLookupSwarmRequest(request: ExtRequest): Promise<unknown> {
  const base = await runtimeBridgeUrl();
  if (!base) throw new Error('Set the HTTPS Worker URL to look up addresses or run a swarm.');
  const root = base.replace(/\/+$/, '');
  if (request.type === 'LOOKUP_ADDRESS') {
    const url = new URL(`${root}/api/ens/lookup`);
    url.searchParams.set('address', request.address);
    if (request.coinType != null) url.searchParams.set('coinType', String(request.coinType));
    if (request.walrus) url.searchParams.set('walrus', 'true');
    const res = await fetch(url);
    const body = await res.json() as { ok?: boolean; error?: string };
    if (!res.ok || body.ok === false) throw new Error(body.error ?? 'Address lookup failed.');
    return body;
  }
  if (request.type === 'SWARM_FANOUT') {
    const stored = await loadStoredSession();
    const res = await fetch(`${root}/api/swarm/fanout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        owner: request.owner ?? stored.account?.address,
        agentCapIds: request.agentCapIds,
        tasks: request.tasks,
        pinWalrus: request.pinWalrus,
        network: stored.network,
      }),
    });
    const body = await res.json() as { ok?: boolean; error?: string };
    if (!res.ok || body.ok === false) throw new Error(body.error ?? 'Swarm fan-out failed.');
    return body;
  }
  throw new Error('Unknown lookup request.');
}

async function handleTankRequest(request: ExtRequest): Promise<unknown> {
  const base = await runtimeBridgeUrl();
  if (!base) throw new Error('Set the HTTPS Worker URL to manage the Gas & IKA Tank.');
  const stored = await loadStoredSession();
  const owner = stored.account?.address;
  if (!owner) throw new Error('Sign in with a Sui alias first.');
  const root = base.replace(/\/+$/, '');
  if (request.type === 'GET_GAS_TANK') {
    const res = await fetch(`${root}/api/tank/${encodeURIComponent(owner)}`);
    const body = await res.json() as { ok?: boolean; tank?: unknown; error?: string };
    if (!res.ok) {
      if (res.status === 404) return { tank: null };
      throw new Error(body.error ?? 'Could not load the Gas & IKA Tank.');
    }
    return body;
  }
  if (request.type === 'CONFIGURE_GAS_TANK') {
    const res = await fetch(`${root}/api/tank/configure`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ownerSuiAddress: owner,
        monthlyBudgetUsdcUnits: request.monthlyBudgetUsdcUnits,
        suiBps: request.suiBps,
        ikaBps: request.ikaBps,
        presignTarget: request.presignTarget,
      }),
    });
    const body = await res.json() as { ok?: boolean; tank?: unknown; error?: string };
    if (!res.ok) throw new Error(body.error ?? 'Could not configure the Gas & IKA Tank.');
    return body;
  }
  if (request.type === 'TANK_TOPUP_QUOTE') {
    const res = await fetch(`${root}/api/tank/topup-quote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ownerSuiAddress: owner, usdcUnits: request.usdcUnits }),
    });
    const body = await res.json() as { ok?: boolean; error?: string };
    if (!res.ok) throw new Error(body.error ?? 'Could not quote a tank top-up.');
    return body;
  }
  if (request.type === 'APPLY_TANK_TOPUP') {
    const res = await fetch(`${root}/api/tank/apply-topup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ownerSuiAddress: owner, usdcUnits: request.usdcUnits }),
    });
    const body = await res.json() as { ok?: boolean; error?: string };
    if (!res.ok) throw new Error(body.error ?? 'Could not record the tank top-up.');
    return body;
  }
  if (request.type === 'LINK_TANK_ALIAS') {
    const res = await fetch(`${root}/api/tank/link-alias`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ownerSuiAddress: owner,
        kind: request.kind,
        id: request.id,
        label: request.label,
        spendCapUsdcUnits: request.spendCapUsdcUnits,
      }),
    });
    const body = await res.json() as { ok?: boolean; error?: string };
    if (!res.ok) throw new Error(body.error ?? 'Could not link the alias to the tank.');
    return body;
  }
  throw new Error('Unknown tank request.');
}

async function handleBridgeHello(port: chrome.runtime.Port, message: {
  state?: string;
  accounts?: { address: string; label?: string }[];
  authMethod?: string;
  passkeyPublicKeyB64?: string;
  passkeyCredentialIdB64?: string;
  walletName?: string;
  solanaAddress?: string;
}): Promise<void> {
  const extras = await extraOrigins();
  const origin = port.sender?.origin ?? port.sender?.url;
  if (!origin || !isAllowedBridgeOrigin(origin, extras)) {
    throw new Error('This site is not allowed to talk to Sui USDC.');
  }
  const stored = (await chrome.storage.local.get(BRIDGE_STATE_KEY))[BRIDGE_STATE_KEY] as StoredBridgeState | undefined;
  assertFreshBridgeState(message.state ?? '', stored);
  await chrome.storage.local.set({ [BRIDGE_STATE_KEY]: consumeBridgeState(stored!) });
  const accounts = message.accounts ?? [];
  const primary = accounts[0];
  if (!primary?.address) throw new Error('The auth bridge did not return a Sui account.');
  const current = await loadStoredSession();
  const authMethod = normalizeAuthMethod(message.authMethod, 'waap') ?? 'waap';
  const solanaAddress = message.solanaAddress ?? current.solanaAddress ?? current.account?.solanaAddress;
  const account = publicAuthRecord({
    authMethod,
    address: primary.address,
    label: primary.label,
    accounts: accounts.map((a) => a.address),
    passkeyPublicKeyB64: message.passkeyPublicKeyB64,
    passkeyCredentialIdB64: message.passkeyCredentialIdB64,
    walletName: message.walletName,
    solanaAddress,
  });
  await saveStoredSession({
    account,
    authMethod,
    solanaAddress,
    connectedAt: Date.now(),
  });
  bridgePort = port;
  helloWaiter?.resolve(accounts);
}

async function handleBridgeSolana(port: chrome.runtime.Port, message: {
  state?: string;
  solanaAddress?: string;
  walletName?: string;
}): Promise<void> {
  const extras = await extraOrigins();
  const origin = port.sender?.origin ?? port.sender?.url;
  if (!origin || !isAllowedBridgeOrigin(origin, extras)) {
    throw new Error('This site is not allowed to talk to Sui USDC.');
  }
  const stored = (await chrome.storage.local.get(BRIDGE_STATE_KEY))[BRIDGE_STATE_KEY] as StoredBridgeState | undefined;
  assertFreshBridgeState(message.state ?? '', stored);
  await chrome.storage.local.set({ [BRIDGE_STATE_KEY]: consumeBridgeState(stored!) });
  const solanaAddress = message.solanaAddress?.trim();
  if (!solanaAddress) throw new Error('The auth bridge did not return a Solana address.');
  const current = await loadStoredSession();
  const account = current.account
    ? { ...current.account, solanaAddress, walletName: current.account.walletName ?? message.walletName }
    : undefined;
  await saveStoredSession({
    account,
    solanaAddress,
  });
  bridgePort = port;
  helloWaiter?.resolve([{ address: solanaAddress }]);
}

chrome.runtime.onConnectExternal.addListener((port) => {
  if (port.name !== 'waap-bridge' && port.name !== 'auth-bridge') {
    port.disconnect();
    return;
  }
  void extraOrigins().then((extras) => {
    const origin = port.sender?.origin ?? port.sender?.url;
    if (!origin || !isAllowedBridgeOrigin(origin, extras)) {
      port.disconnect();
    }
  });

  port.onMessage.addListener((message: {
    type?: string;
    state?: string;
    accounts?: { address: string; label?: string }[];
    authMethod?: string;
    passkeyPublicKeyB64?: string;
    passkeyCredentialIdB64?: string;
    walletName?: string;
    solanaAddress?: string;
    requestId?: string;
    ok?: boolean;
    data?: unknown;
    error?: string;
  }) => {
    void (async () => {
      try {
        if (message.type === 'WAAP_BRIDGE_HELLO' || message.type === 'AUTH_BRIDGE_HELLO') {
          await handleBridgeHello(port, message);
          return;
        }
        if (message.type === 'AUTH_BRIDGE_SOLANA') {
          await handleBridgeSolana(port, message);
          return;
        }
        if ((message.type === 'WAAP_BRIDGE_RESULT' || message.type === 'AUTH_BRIDGE_RESULT') && message.requestId) {
          const waiter = pendingBridge.get(message.requestId);
          if (!waiter) return;
          pendingBridge.delete(message.requestId);
          if (message.ok) waiter.resolve(message.data);
          else waiter.reject(new Error(message.error ?? 'WaaP bridge request failed.'));
        }
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        port.postMessage({ type: 'WAAP_BRIDGE_ERROR', error: text });
        helloWaiter?.reject(error instanceof Error ? error : new Error(text));
        port.disconnect();
      }
    })();
  });

  port.onDisconnect.addListener(() => {
    if (bridgePort === port) bridgePort = null;
    for (const [id, waiter] of pendingBridge) {
      waiter.reject(new Error('The auth bridge tab closed. Open Sui USDC and sign in again.'));
      pendingBridge.delete(id);
    }
  });
});


async function signOnBridge(bytes: Uint8Array): Promise<{ signature: string; bytes?: string }> {
  const result = (await sendToBridge({ type: 'SIGN_TRANSACTION', txBytesB64: bytesToBase64(bytes) })) as { signature?: string; bytes?: string };
  if (!result.signature) throw new Error('The auth bridge did not return a transaction signature.');
  return { signature: result.signature, bytes: result.bytes };
}

async function signAndExecuteOnBridge(bytes: Uint8Array, network: SuiNetwork): Promise<{ digest: string; signature?: string }> {
  const result = (await sendToBridge({ type: 'SIGN_AND_EXECUTE', txBytesB64: bytesToBase64(bytes) })) as {
    digest?: string;
    signature?: string;
    bytes?: string;
  };
  if (result.digest) return { digest: result.digest, signature: result.signature };
  if (result.signature) {
    const transaction = result.bytes ? base64ToBytes(result.bytes) : bytes;
    const executed = await executeSignedTransaction({ network, transaction, signatures: [result.signature] });
    return { digest: executed.digest, signature: result.signature };
  }
  throw new Error('The auth bridge did not return a signature or digest.');
}

async function withWaap<T>(run: () => Promise<T>, action: string): Promise<T> {
  const bridge = await runtimeBridgeUrl();
  if (bridge) {
    if (!bridgePort) {
      await openBridgeTab(action);
      await waitForHello();
    }
    return run();
  }
  await ensureOffscreen();
  return run();
}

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
    case 'SET_BRIDGE_URL': {
      const url = request.url.trim();
      await chrome.storage.local.set({ [BRIDGE_URL_KEY]: url });
      if (url && url !== 'off') await closeOffscreen();
      return localSession();
    }
    case 'GET_SESSION':
    case 'REFRESH_BALANCE':
      return localSession();
    case 'SET_NETWORK': {
      await saveStoredSession({ network: request.network as SuiNetwork });
      return localSession();
    }
    case 'GET_IKA_STATUS': {
      if (await runtimeBridgeUrl()) {
        const stored = await loadStoredSession();
        if (!stored.account?.address) throw new Error('Sign in first.');
        const { getCrossChainStatus } = await import('../shared/ika');
        const ika = await getCrossChainStatus(stored.account.address, stored.network ?? getDefaultNetwork(), {
          ensName: stored.ensName ?? stored.account.ensName,
          suinsName: stored.suinsName ?? stored.account.suinsName,
        });
        await saveStoredSession({ ika });
        return ika;
      }
      await ensureOffscreen();
      const res = await sendToOffscreen(request);
      if (!res.ok) throw new Error(res.error);
      return res.data;
    }
    case 'CONNECT_PASSKEY':
    case 'CONNECT_BRAVE_WALLET':
    case 'CONNECT_BRAVE_SOLANA':
    case 'CONNECT_WAAP': {
      if (await runtimeBridgeUrl()) {
        await closeOffscreen();
        const action = request.type === 'CONNECT_PASSKEY'
          ? (request.action === 'create' ? 'passkey-create' : request.action === 'signin' ? 'passkey-signin' : 'passkey')
          : request.type === 'CONNECT_BRAVE_WALLET'
            ? 'wallet'
            : request.type === 'CONNECT_BRAVE_SOLANA'
              ? 'solana'
              : 'waap';
        await openBridgeTab(action);
        await waitForHello();
        return localSession();
      }
      if (request.type !== 'CONNECT_WAAP') {
        throw new Error('Set the HTTPS bridge URL (the deployed Worker) so Brave can create a passkey or connect a wallet.');
      }
      await openOnboarding('?connect=1');
      return localSession();
    }
    case 'DISCONNECT': {
      if (bridgePort) {
        try { await sendToBridge({ type: 'DISCONNECT' }, 8_000); } catch { /* ignore */ }
        try { bridgePort.disconnect(); } catch { /* ignore */ }
        bridgePort = null;
      }
      if (await runtimeBridgeUrl()) {
        const { clearStoredSession } = await import('../shared/session');
        await clearStoredSession();
        return localSession();
      }
      await ensureOffscreen();
      const res = await sendToOffscreen(request);
      if (!res.ok) throw new Error(res.error);
      return res.data;
    }
    case 'LOOKUP_ADDRESS':
    case 'SWARM_FANOUT':
      return handleLookupSwarmRequest(request);
    case 'GET_GAS_TANK':
    case 'CONFIGURE_GAS_TANK':
    case 'TANK_TOPUP_QUOTE':
    case 'APPLY_TANK_TOPUP':
    case 'LINK_TANK_ALIAS':
      return handleTankRequest(request);
    case 'RESOLVE_SUINS':
    case 'RESOLVE_RECIPIENT':
    case 'RESOLVE_ENS':
    case 'RESOLVE_OWN_ALIAS':
    case 'LINK_ENS_NAME':
    case 'PREPARE_ENS_SYNC':
      return handleEnsWalletRequest(request, { workerBaseUrl: await runtimeBridgeUrl() });
    case 'SEND_USDC':
    case 'PROVISION_IKA':
    case 'DAPP_SIGN_TRANSACTION':
    case 'DAPP_SIGN_AND_EXECUTE':
    case 'DAPP_SIGN_PERSONAL_MESSAGE': {
      if (await runtimeBridgeUrl()) {
        if (request.type === 'SEND_USDC') {
          const stored = await loadStoredSession();
          const senderAddr = stored.account?.address;
          if (!senderAddr) throw new Error('Sign in before sending USDC.');
          const { sendUsdc } = await import('../shared/wallet-ops');
          const network = stored.network ?? getDefaultNetwork();
          return withWaap(() => sendUsdc({
            network,
            sender: senderAddr,
            recipientInput: request.recipient,
            amount: request.amount,
            signAndExecute: async (bytes) => signAndExecuteOnBridge(bytes, network),
            signTransaction: async (bytes) => signOnBridge(bytes),
          }), 'sign');
        }
        if (request.type === 'PROVISION_IKA') {
          const stored = await loadStoredSession();
          const address = stored.account?.address;
          if (!address) throw new Error('Sign in first.');
          const { provisionDWallet, curveFromName } = await import('../shared/ika');
          const network = stored.network ?? getDefaultNetwork();
          const ika = await withWaap(() => provisionDWallet(address, network, {
            requestedCurve: curveFromName(request.curve ?? 'secp256k1'),
            alias: { ensName: stored.ensName ?? stored.account?.ensName, suinsName: stored.suinsName ?? stored.account?.suinsName },
            signTransaction: async (bytes) => signOnBridge(bytes),
            signAndExecuteTransaction: async (bytes) => signAndExecuteOnBridge(bytes, network),
            signPersonalMessage: async (message) => (await sendToBridge({ type: 'SIGN_PERSONAL_MESSAGE', messageB64: bytesToBase64(message) })) as { signature: string },
          }), 'sign');
          await saveStoredSession({ ika });
          return ika;
        }
        const payload =
          request.type === 'DAPP_SIGN_PERSONAL_MESSAGE'
            ? { type: 'SIGN_PERSONAL_MESSAGE', messageB64: request.message }
            : {
                type: request.type === 'DAPP_SIGN_AND_EXECUTE' ? 'SIGN_AND_EXECUTE' : 'SIGN_TRANSACTION',
                txBytesB64: request.transactionBlock,
              };
        return withWaap(() => sendToBridge(payload), 'sign');
      }
      await ensureOffscreen();
      const res = await sendToOffscreen(request);
      if (!res.ok) throw new Error(res.error);
      return res.data;
    }
    case 'DAPP_CONNECT': {
      const stored = await loadStoredSession();
      if (!stored.account?.address) {
        if (await runtimeBridgeUrl()) await openBridgeTab('login');
        else await openOnboarding('?connect=1');
        throw new Error('Open Sui USDC and sign in first.');
      }
      return { accounts: stored.account.accounts ?? [stored.account.address], address: stored.account.address };
    }
    case 'DAPP_DISCONNECT':
      return { ok: true };
    case 'GET_CREATOR_DISCOVERY': {
      return discoverCreatorForActiveTab(sender);
    }
    case 'PING':
      return { ready: true, bridge: Boolean(await runtimeBridgeUrl()), bridgeConnected: Boolean(bridgePort) };
    default:
      throw new Error(`Unsupported request: ${(request as ExtRequest).type}`);
  }
}


async function discoverCreatorForActiveTab(sender?: chrome.runtime.MessageSender): Promise<CreatorDiscovery | null> {
  const lastFocused = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const current = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = pickActiveHttpTab([
    sender?.tab,
    ...lastFocused,
    ...current,
  ]);
  const tabId = tab?.id ?? sender?.tab?.id;
  if (tabId == null) return null;

  try {
    const response = await chrome.tabs.sendMessage(tabId, { type: 'GET_CREATOR_DISCOVERY' }) as ExtResponse;
    if (response?.ok && response.data) return response.data as CreatorDiscovery;
  } catch {
    /* content script may be missing; fall through */
  }

  if (chrome.scripting?.executeScript) {
    try {
      const [injected] = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => ({
          html: document.documentElement?.outerHTML ?? '',
          url: location.href,
          title: document.title,
        }),
      });
      const snapshot = injected?.result as { html?: string; url?: string; title?: string } | undefined;
      const fromDom = creatorDiscoveryFromSnapshot(snapshot ?? {});
      if (fromDom) return fromDom;
    } catch {
      /* executeScript may be blocked on this origin */
    }
  }

  const pageUrl = tab?.url;
  if (pageUrl && /^https?:/i.test(pageUrl)) {
    try {
      const settings = await chrome.storage.local.get(['authBridgeUrl', 'sui-usdc:bridgeUrl']);
      const raw = (settings.authBridgeUrl || settings['sui-usdc:bridgeUrl'] || getBridgeUrl()) as string;
      const origin = String(raw).replace(/\/+$/, '');
      if (origin.startsWith('http')) {
        const discoverUrl = `${origin}/api/creator/discover?url=${encodeURIComponent(pageUrl)}`;
        const res = await fetch(discoverUrl);
        if (res.ok) {
          const body = await res.json() as { ok?: boolean; discovery?: CreatorDiscovery };
          if (body.ok && body.discovery) return body.discovery;
        }
      }
    } catch {
      return null;
    }
  }
  return null;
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
  void (async () => {
    if (await runtimeBridgeUrl()) await closeOffscreen();
  })();
});

chrome.runtime.onStartup.addListener(() => {
  void (async () => {
    if (await runtimeBridgeUrl()) await closeOffscreen();
  })();
});

