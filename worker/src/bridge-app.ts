/**
 * Browser entry for the HTTPS auth bridge (also served at /waap-bridge).
 *
 * Passkeys and Wallet Standard wallets require this real https:// origin:
 * WebAuthn uses location.hostname as the rpId, and Brave injects providers here.
 *
 * WaaP is a third option, started only on a user click. Official API:
 *   initWaaPSquid({ chains: ['evm','sui'], environment, deferIframe })
 *   session.login() then optional squid.onboard(), then sui.connect()
 *   and evm.request({ method: 'eth_requestAccounts' }).
 * The deprecated initWaaPSui / useStaging / github socials are not used.
 * The same /bridge.js bundle also boots Sign in with WaaP on /pay and
 * /demo/creator (see bootPublicWaapPage).
 */
import {
  connectWaapMultichain,
  initWaapWallet,
  type WaapWalletHandle,
} from '../../src/shared/waap';
import {
  BrowserPasskeyProvider,
  findCommonPublicKey,
  PasskeyKeypair,
} from '@mysten/sui/keypairs/passkey';
import { getWallets } from '@mysten/wallet-standard';
import type { AuthMethod } from '../../src/shared/auth';
import { detectWalletEnvironment, preferBraveEthereum, type BraveWalletDetection } from '../../src/shared/brave-wallet';
import { connectBraveSolana, deriveIkaSolanaUserShareSeed, detectBraveSolana } from '../../src/shared/brave-solana';
import { base64ToBytes, base64UrlToBytes, bytesToBase64, bytesToBase64Url, bytesToHex } from '../../src/shared/encoding';
import {
  parseCredentialId,
  parsePasskeyPublicKey,
  passkeyProviderOptions,
  passkeyProviderOptionsFallback,
  recoverMessageBytes,
  serializeCredentialId,
  serializePasskeyPublicKey,
} from '../../src/shared/passkey';

type Status = 'info' | 'ok' | 'err';

interface BridgeAccount {
  address: string;
  label?: string;
}

type FeatureFn = {
  connect?: () => Promise<unknown>;
  disconnect?: () => Promise<void>;
  signTransaction?: (input: unknown) => Promise<unknown>;
  signAndExecuteTransaction?: (input: unknown) => Promise<unknown>;
  signPersonalMessage?: (input: unknown) => Promise<unknown>;
  signMessage?: (input: unknown) => Promise<unknown>;
};

function setStatus(message: string, kind: Status = 'info'): void {
  const el = document.getElementById('status');
  if (!el) return;
  el.textContent = message;
  el.className = `status ${kind}`;
}

function setBlurb(message: string): void {
  const el = document.getElementById('blurb');
  if (el) el.textContent = message;
}

function params(): URLSearchParams {
  return new URLSearchParams(window.location.search);
}

function showChooser(visible: boolean): void {
  const el = document.getElementById('chooser');
  if (el) el.hidden = !visible;
}

function setBusy(busy: boolean): void {
  for (const id of ['btn-passkey-create', 'btn-passkey-signin', 'btn-wallet', 'btn-solana', 'btn-waap']) {
    const btn = document.getElementById(id);
    if (btn instanceof HTMLButtonElement) btn.disabled = busy;
  }
}

type AuthSessionView = {
  signedIn?: boolean;
  method?: string;
  address?: string;
  credentialId?: string;
  label?: string;
};

function isExtensionMode(): boolean {
  return Boolean((params().get('extId') ?? '') && (params().get('state') ?? ''));
}

function extensionRuntimeAvailable(): boolean {
  return typeof chrome !== 'undefined' && Boolean(chrome.runtime?.connect);
}

function isStandaloneMode(): boolean {
  return !isExtensionMode() || !extensionRuntimeAvailable();
}

function shortId(value: string, head = 8, tail = 6): string {
  if (value.length <= head + tail + 1) return value;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

async function authApi<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (!headers.has('content-type')) headers.set('content-type', 'application/json');
  const res = await fetch(path, { credentials: 'same-origin', ...init, headers });
  const body = await res.json().catch(() => ({})) as { error?: string } & T;
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

function hideSignedIn(): void {
  const panel = document.getElementById('signed-in');
  if (panel) panel.hidden = true;
}

function showSignedIn(session: AuthSessionView): void {
  const panel = document.getElementById('signed-in');
  const label = document.getElementById('signed-in-label');
  const detail = document.getElementById('signed-in-detail');
  showChooser(false);
  if (panel) panel.hidden = false;
  const method = session.label || session.method || 'account';
  const id = session.address || session.credentialId || '';
  if (label) label.textContent = `Signed in with ${method}`;
  if (detail) {
    const cred = session.credentialId && (session.method === 'passkey' || method === 'Passkey')
      ? ` · credential ${shortId(session.credentialId, 10, 8)}`
      : '';
    detail.textContent = id ? `${shortId(id)}${cred}` : 'Session is active on this device.';
  }
  setStatus('You are signed in on this page. Private keys never leave your authenticator or wallet.', 'ok');
  setBlurb('This tab holds an Atlas session cookie. Sign out any time. This page never sees a private key or seed phrase, and it will never auto-sign a transaction.');
}

function toggleButton(id: string, visible: boolean): void {
  const btn = document.getElementById(id);
  if (btn) btn.hidden = !visible;
}

function applyProviderVisibility(): void {
  const passkeyOk = typeof window.PublicKeyCredential === 'function';
  const eth = preferBraveEthereum(window);
  const solana = detectBraveSolana(window);
  const injectedSolana = (window as unknown as { solana?: { signMessage?: unknown } }).solana;
  const solanaOk = Boolean(solana.available || injectedSolana?.signMessage);
  toggleButton('btn-passkey-create', passkeyOk);
  toggleButton('btn-passkey-signin', passkeyOk);
  toggleButton('btn-wallet', Boolean(eth?.request));
  toggleButton('btn-solana', solanaOk);
  const notes: string[] = [];
  if (!passkeyOk) notes.push('Passkeys are not available in this browser.');
  if (!eth?.request) notes.push('Brave Wallet (EVM) was not found in this tab. Open this page in Brave and unlock Wallet to use it.');
  if (!solanaOk) notes.push('Brave Solana is not available here (common on Brave Android). You can still use a passkey or Brave Wallet.');
  const el = document.getElementById('provider-notes');
  if (el) el.textContent = notes.join(' ');
}

function restorePublicKeyCreate(options: Record<string, unknown>): PublicKeyCredentialCreationOptions {
  const user = (options.user ?? {}) as Record<string, unknown>;
  return {
    ...options,
    challenge: base64UrlToBytes(String(options.challenge)),
    user: {
      ...user,
      id: base64UrlToBytes(String(user.id)),
      name: String(user.name ?? 'atlas-user'),
      displayName: String(user.displayName ?? 'Brave Shield Agents'),
    },
  } as unknown as PublicKeyCredentialCreationOptions;
}

function restorePublicKeyRequest(options: Record<string, unknown>): PublicKeyCredentialRequestOptions {
  return {
    ...options,
    challenge: base64UrlToBytes(String(options.challenge)),
    allowCredentials: Array.isArray(options.allowCredentials)
      ? (options.allowCredentials as Array<Record<string, unknown>>).map((cred) => ({
          ...cred,
          id: base64UrlToBytes(String(cred.id)),
          type: 'public-key' as const,
        }))
      : undefined,
  } as unknown as PublicKeyCredentialRequestOptions;
}

function serializePublicKeyCredential(cred: PublicKeyCredential, challengeId: string): Record<string, unknown> {
  const response = cred.response;
  const payload: Record<string, unknown> = {
    clientDataJSON: bytesToBase64Url(new Uint8Array(response.clientDataJSON)),
  };
  if ('attestationObject' in response) {
    payload.attestationObject = bytesToBase64Url(new Uint8Array((response as AuthenticatorAttestationResponse).attestationObject));
  }
  if ('authenticatorData' in response) {
    const assertion = response as AuthenticatorAssertionResponse;
    payload.authenticatorData = bytesToBase64Url(new Uint8Array(assertion.authenticatorData));
    payload.signature = bytesToBase64Url(new Uint8Array(assertion.signature));
    if (assertion.userHandle) payload.userHandle = bytesToBase64Url(new Uint8Array(assertion.userHandle));
  }
  return {
    challengeId,
    id: cred.id,
    rawId: bytesToBase64Url(new Uint8Array(cred.rawId)),
    type: cred.type,
    response: payload,
  };
}

async function standalonePasskey(mode: 'create' | 'assert'): Promise<void> {
  if (typeof window.PublicKeyCredential !== 'function') {
    throw new Error('Passkeys are not available in this browser. Try Brave on this device.');
  }
  const options = await authApi<{ challengeId: string; publicKey: Record<string, unknown> }>('/api/auth/passkey/options', {
    method: 'POST',
    body: JSON.stringify({ mode }),
  });
  const cred = mode === 'create'
    ? await navigator.credentials.create({ publicKey: restorePublicKeyCreate(options.publicKey) })
    : await navigator.credentials.get({ publicKey: restorePublicKeyRequest(options.publicKey) });
  if (!(cred instanceof PublicKeyCredential)) throw new Error('The authenticator did not return a passkey credential.');
  const session = await authApi<AuthSessionView>('/api/auth/passkey/verify', {
    method: 'POST',
    body: JSON.stringify(serializePublicKeyCredential(cred, options.challengeId)),
  });
  authMethod = 'passkey';
  showSignedIn(session);
}

function utf8ToHex(text: string): string {
  return `0x${bytesToHex(new TextEncoder().encode(text))}`;
}

async function personalSignEvm(provider: { request?: (args: { method: string; params?: unknown[] }) => Promise<unknown> }, address: string, message: string): Promise<string> {
  if (typeof provider.request !== 'function') throw new Error('No EIP-1193 provider is available.');
  try {
    return String(await provider.request({ method: 'personal_sign', params: [utf8ToHex(message), address] }));
  } catch {
    return String(await provider.request({ method: 'personal_sign', params: [message, address] }));
  }
}

async function standaloneBraveWallet(): Promise<void> {
  const provider = preferBraveEthereum(window);
  if (!provider?.request) {
    throw new Error('Brave Wallet was not found in this tab. Open this page in Brave and unlock Wallet, then retry.');
  }
  setStatus('Connecting Brave Wallet… approve the account request. Next you will sign a message, never a transaction.');
  const evmAccounts = await provider.request({ method: 'eth_requestAccounts' });
  const list = Array.isArray(evmAccounts) ? evmAccounts.map(String) : [];
  const address = list[0];
  if (!address) throw new Error('Brave Wallet did not return an account.');
  let chainId: number | string = 1;
  try {
    const raw = await provider.request({ method: 'eth_chainId' });
    chainId = Number.parseInt(String(raw), 16) || 1;
  } catch {
    // The SIWE message still binds the minted nonce and origin.
  }
  const minted = await authApi<{ challengeId: string; message: string }>('/api/auth/challenge', {
    method: 'POST',
    body: JSON.stringify({ purpose: 'siwe', address, chainId }),
  });
  setStatus('Approve the sign-in message in Brave Wallet. This is not a transaction.');
  const signature = await personalSignEvm(provider, address, minted.message);
  const session = await authApi<AuthSessionView>('/api/auth/siwe/verify', {
    method: 'POST',
    body: JSON.stringify({ challengeId: minted.challengeId, address, signature, message: minted.message }),
  });
  authMethod = 'brave-wallet';
  accounts = [{ address, label: 'Brave Wallet' }];
  showSignedIn(session);
}

function signatureBytes(signed: unknown): Uint8Array {
  if (signed instanceof Uint8Array) return signed;
  if (Array.isArray(signed)) return Uint8Array.from(signed);
  if (signed && typeof signed === 'object') {
    const rec = signed as { signature?: unknown };
    if (rec.signature instanceof Uint8Array) return rec.signature;
    if (Array.isArray(rec.signature)) return Uint8Array.from(rec.signature);
  }
  throw new Error('The Solana wallet did not return a signature.');
}

async function standaloneSolana(): Promise<void> {
  const detected = detectBraveSolana(window);
  const provider = detected.provider ?? (window as unknown as { solana?: typeof detected.provider }).solana;
  if (!provider) {
    throw new Error('Brave Wallet Solana was not found. This is common on Brave Android. Use a passkey or Brave Wallet instead.');
  }
  const connected = await connectBraveSolana(provider);
  const minted = await authApi<{ challengeId: string; message: string }>('/api/auth/challenge', {
    method: 'POST',
    body: JSON.stringify({ purpose: 'solana', address: connected.address }),
  });
  setStatus('Approve the sign-in message in Brave Solana. This is not a transaction.');
  if (typeof provider.signMessage !== 'function') throw new Error('This Solana wallet cannot sign messages.');
  const signed = await provider.signMessage(new TextEncoder().encode(minted.message), 'utf8');
  const session = await authApi<AuthSessionView>('/api/auth/solana/verify', {
    method: 'POST',
    body: JSON.stringify({
      challengeId: minted.challengeId,
      address: connected.address,
      signature: bytesToBase64Url(signatureBytes(signed)),
      message: minted.message,
    }),
  });
  authMethod = 'brave-solana';
  accounts = [{ address: connected.address, label: 'Brave Solana' }];
  showSignedIn(session);
}

async function standaloneWaap(): Promise<void> {
  const evm = waapWallet?.evm;
  const evmAddr = waapWallet?.evmAddress?.();
  if (evm && evmAddr) {
    let chainId: number | string = 1;
    try {
      const raw = await evm.request({ method: 'eth_chainId' });
      chainId = Number.parseInt(String(raw), 16) || 1;
    } catch {
      // Bound by origin + nonce even if chain id is unknown.
    }
    const minted = await authApi<{ challengeId: string; message: string }>('/api/auth/challenge', {
      method: 'POST',
      body: JSON.stringify({ purpose: 'waap', address: evmAddr, chainId }),
    });
    setStatus('Approve the WaaP sign-in message. This is not a transaction.');
    const signature = await personalSignEvm(evm, evmAddr, minted.message);
    const session = await authApi<AuthSessionView>('/api/auth/waap/verify', {
      method: 'POST',
      body: JSON.stringify({ kind: 'siwe', challengeId: minted.challengeId, address: evmAddr, signature, message: minted.message }),
    });
    showSignedIn({ ...session, address: evmAddr, label: 'WaaP' });
    return;
  }
  const sui = accounts[0]?.address;
  if (!sui || !waapWallet) throw new Error('WaaP login did not return an account to verify.');
  const minted = await authApi<{ challengeId: string; message: string }>('/api/auth/challenge', {
    method: 'POST',
    body: JSON.stringify({ purpose: 'waap', address: sui }),
  });
  setStatus('Approve the WaaP sign-in message. This is not a transaction.');
  const signed = await waapWallet.signPersonalMessage(new TextEncoder().encode(minted.message));
  const session = await authApi<AuthSessionView>('/api/auth/waap/verify', {
    method: 'POST',
    body: JSON.stringify({ kind: 'sui', challengeId: minted.challengeId, address: sui, signature: signed.signature, message: minted.message }),
  });
  showSignedIn(session);
}

async function signOutStandalone(): Promise<void> {
  setBusy(true);
  try {
    await authApi('/api/auth/logout', { method: 'POST', body: '{}' });
    hideSignedIn();
    showChooser(true);
    applyProviderVisibility();
    setStatus('Signed out. You can sign in again with a passkey, Brave Wallet, or WaaP.');
    setBlurb('Sign in on this HTTPS page hosted by Atlas. Passkeys stay in Brave / your device authenticator — this tab never sees a private key or seed phrase.');
  } finally {
    setBusy(false);
  }
}

async function bootStandalone(): Promise<boolean> {
  bindChooser();
  document.getElementById('btn-signout')?.addEventListener('click', () => {
    void signOutStandalone().catch((error: unknown) => setStatus(error instanceof Error ? error.message : String(error), 'err'));
  });
  applyProviderVisibility();
  try {
    const session = await authApi<AuthSessionView>('/api/auth/session');
    if (session.signedIn) {
      showSignedIn(session);
      return true;
    }
  } catch {
    // Fall through and show the chooser.
  }
  hideSignedIn();
  showChooser(true);
  if (isExtensionMode() && !extensionRuntimeAvailable()) {
    setStatus('The extension is not available in this tab, so this page will sign you in on Atlas directly. Choose a method below.');
  } else {
    setStatus('Choose a sign-in method. Passkeys work in Brave without the extension.');
  }
  return false;
}

function feature(wallet: { features?: Record<string, FeatureFn> }, names: string[]): FeatureFn {
  const features = wallet.features ?? {};
  for (const name of names) {
    if (features[name]) return features[name];
  }
  return {};
}

function readAccounts(wallet: { accounts?: unknown }): BridgeAccount[] {
  const raw = wallet.accounts;
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && 'get' in (raw as object)
      ? Array.from((raw as { get?: () => unknown[] }).get?.() ?? [])
      : [];
  const accounts: BridgeAccount[] = [];
  for (const item of list) {
    const rec = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
    const address = String(rec.address ?? rec.suiAddress ?? '');
    if (!address) continue;
    accounts.push({ address, label: rec.label ? String(rec.label) : undefined });
  }
  return accounts;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function makePasskeyProvider(allowCrossPlatform: boolean): BrowserPasskeyProvider {
  const rpId = window.location.hostname;
  const options = allowCrossPlatform ? passkeyProviderOptionsFallback(rpId) : passkeyProviderOptions(rpId);
  return new BrowserPasskeyProvider('Sui USDC', options);
}

let passkeySigner: PasskeyKeypair | null = null;
let standardWallet: { features?: Record<string, FeatureFn>; accounts?: unknown; name?: string } | null = null;
let waapWallet: WaapWalletHandle | null = null;
let authMethod: AuthMethod | null = null;
let accounts: BridgeAccount[] = [];
let passkeyPublicKeyB64: string | undefined;
let passkeyCredentialIdB64: string | undefined;
let walletName: string | undefined;
let port: chrome.runtime.Port | null = null;

function currentDetection(): BraveWalletDetection {
  try {
    return detectWalletEnvironment(window, getWallets().get());
  } catch {
    return detectWalletEnvironment(window, []);
  }
}

function renderWalletStatus(): BraveWalletDetection {
  const detected = currentDetection();
  const el = document.getElementById('wallet-status');
  if (el) el.textContent = detected.status;
  return detected;
}

async function helloExtension(): Promise<void> {
  const extId = params().get('extId') ?? '';
  const state = params().get('state') ?? '';
  if (!port) {
    port = chrome.runtime.connect(extId, { name: 'auth-bridge' });
    bindPort(port);
  }
  port.postMessage({
    type: 'AUTH_BRIDGE_HELLO',
    state,
    accounts,
    authMethod,
    passkeyPublicKeyB64,
    passkeyCredentialIdB64,
    walletName,
  });
  const addr = accounts[0]?.address ?? '';
  setStatus(`Connected. Keep this tab open to approve sends. Signed in as ${addr.slice(0, 10)}…`, 'ok');
  setBlurb('You are signed in. This tab stays open so the extension can request signatures. Your private key never leaves the authenticator or wallet.');
  showChooser(false);
}

function bindPort(next: chrome.runtime.Port): void {
  next.onMessage.addListener((message: {
    type?: string;
    requestId?: string;
    txBytesB64?: string;
    messageB64?: string;
  }) => {
    void handleBridgeRequest(next, message);
  });
  next.onDisconnect.addListener(() => {
    if (port === next) port = null;
    setStatus('Disconnected from the extension. You can close this tab.', 'info');
  });
}

async function handleBridgeRequest(active: chrome.runtime.Port, message: {
  type?: string;
  requestId?: string;
  txBytesB64?: string;
  messageB64?: string;
}): Promise<void> {
  const requestId = message.requestId ?? '';
  try {
    if (message.type === 'PING') {
      active.postMessage({ type: 'AUTH_BRIDGE_RESULT', requestId, ok: true, data: { ready: true, accounts, authMethod } });
      return;
    }
    if (message.type === 'DISCONNECT') {
      if (standardWallet) {
        const disconnect = feature(standardWallet, ['standard:disconnect']).disconnect;
        if (disconnect) await disconnect();
      }
      if (waapWallet) {
        await waapWallet.disconnect();
        waapWallet = null;
      }
      passkeySigner = null;
      active.postMessage({ type: 'AUTH_BRIDGE_RESULT', requestId, ok: true, data: { disconnected: true } });
      return;
    }
    if (message.type === 'SIGN_TRANSACTION') {
      const result = await signTransaction(base64ToBytes(message.txBytesB64 ?? ''));
      active.postMessage({ type: 'AUTH_BRIDGE_RESULT', requestId, ok: true, data: result });
      return;
    }
    if (message.type === 'SIGN_AND_EXECUTE') {
      const result = await signAndExecute(base64ToBytes(message.txBytesB64 ?? ''));
      active.postMessage({ type: 'AUTH_BRIDGE_RESULT', requestId, ok: true, data: result });
      return;
    }
    if (message.type === 'SIGN_PERSONAL_MESSAGE') {
      const result = await signPersonalMessage(base64ToBytes(message.messageB64 ?? ''));
      active.postMessage({ type: 'AUTH_BRIDGE_RESULT', requestId, ok: true, data: result });
      return;
    }
    throw new Error(`Unknown bridge request: ${message.type}`);
  } catch (error) {
    active.postMessage({
      type: 'AUTH_BRIDGE_RESULT',
      requestId,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function signTransaction(txBytes: Uint8Array): Promise<{ signature: string; bytes?: string }> {
  if (authMethod === 'passkey') {
    const signer = await ensurePasskeySigner();
    setStatus('Approve this transaction with your passkey…');
    const signed = await signer.signTransaction(txBytes);
    setStatus('Transaction approved. Relaying the signature to the extension.', 'ok');
    return { signature: signed.signature, bytes: signed.bytes };
  }
  if (waapWallet && authMethod === 'waap') {
    setStatus('Approve this Sui transaction in the official WaaP iframe…');
    const signed = await waapWallet.signTransaction(txBytes);
    setStatus('Transaction approved in WaaP. Relaying the signature to the extension.', 'ok');
    return signed;
  }
  const wallet = standardWallet;
  if (!wallet) throw new Error('No signer is connected. Sign in again.');
  const fn = feature(wallet, ['sui:signTransaction', 'sui:signTransactionBlock']).signTransaction
    ?? (feature(wallet, ['sui:signTransactionBlock']) as { signTransactionBlock?: FeatureFn['signTransaction'] }).signTransactionBlock;
  if (!fn) throw new Error('The connected wallet does not expose sui:signTransaction.');
  const result = asRecord(await fn({ transaction: txBytes, transactionBlock: txBytes }));
  const signature = String(result.signature ?? '');
  if (!signature) throw new Error('The wallet did not return a transaction signature.');
  return { signature, bytes: result.bytes ? String(result.bytes) : bytesToBase64(txBytes) };
}

async function signAndExecute(txBytes: Uint8Array): Promise<{ digest?: string; signature?: string; bytes?: string }> {
  if (authMethod === 'passkey') {
    // Sign here (WebAuthn must stay on this RP origin). The extension submits
    // the signed PTB over gRPC so we do not depend on fullnode CORS from this page.
    const signed = await signTransaction(txBytes);
    return signed;
  }
  if (waapWallet && authMethod === 'waap') {
    setStatus('Approve this Sui transaction in the official WaaP iframe…');
    return waapWallet.signAndExecuteTransaction(txBytes);
  }
  const wallet = standardWallet;
  if (!wallet) throw new Error('No signer is connected. Sign in again.');
  const feat = feature(wallet, ['sui:signAndExecuteTransaction', 'sui:signAndExecuteTransactionBlock']);
  const fn = feat.signAndExecuteTransaction
    ?? (feat as { signAndExecuteTransactionBlock?: FeatureFn['signAndExecuteTransaction'] }).signAndExecuteTransactionBlock;
  if (!fn) {
    const signed = await signTransaction(txBytes);
    return signed;
  }
  const result = asRecord(await fn({ transaction: txBytes, transactionBlock: txBytes }));
  const digest = String(result.digest ?? asRecord(result.result).digest ?? '');
  return {
    digest: digest || undefined,
    signature: result.signature ? String(result.signature) : undefined,
    bytes: result.bytes ? String(result.bytes) : undefined,
  };
}

async function signPersonalMessage(message: Uint8Array): Promise<{ signature: string }> {
  if (authMethod === 'passkey') {
    const signer = await ensurePasskeySigner();
    setStatus('Approve this message with your passkey…');
    const signed = await signer.signPersonalMessage(message);
    return { signature: signed.signature };
  }
  if (waapWallet && authMethod === 'waap') {
    setStatus('Approve this Sui personal message in the official WaaP iframe…');
    return waapWallet.signPersonalMessage(message);
  }
  const wallet = standardWallet;
  if (!wallet) throw new Error('No signer is connected. Sign in again.');
  const feat = feature(wallet, ['sui:signPersonalMessage', 'sui:signMessage']);
  const fn = feat.signPersonalMessage ?? feat.signMessage;
  if (!fn) throw new Error('The connected wallet does not expose sui:signPersonalMessage.');
  const result = asRecord(await fn({ message }));
  const signature = String(result.signature ?? '');
  if (!signature) throw new Error('The wallet did not return a personal-message signature.');
  return { signature };
}

async function ensurePasskeySigner(): Promise<PasskeyKeypair> {
  if (passkeySigner) return passkeySigner;
  const pub = passkeyPublicKeyB64 ?? params().get('passkeyPublicKeyB64') ?? '';
  if (!pub) throw new Error('No passkey public key is available. Sign in with your passkey again.');
  const cred = parseCredentialId(passkeyCredentialIdB64 ?? params().get('passkeyCredentialIdB64') ?? undefined);
  passkeySigner = new PasskeyKeypair(parsePasskeyPublicKey(pub), makePasskeyProvider(true), cred);
  authMethod = 'passkey';
  return passkeySigner;
}

async function createPasskey(): Promise<void> {
  setBusy(true);
  setStatus('Create a passkey in Brave… approve the browser prompt.');
  try {
    if (isStandaloneMode()) {
      await standalonePasskey('create');
      return;
    }
    let signer: PasskeyKeypair;
    try {
      signer = await PasskeyKeypair.getPasskeyInstance(makePasskeyProvider(false));
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (/not allowed|abort|cancel/i.test(text) && !/not supported/i.test(text)) throw error;
      setStatus('Trying a passkey that can also work across devices…');
      signer = await PasskeyKeypair.getPasskeyInstance(makePasskeyProvider(true));
    }
    rememberPasskey(signer);
    await helloExtension();
  } finally {
    setBusy(false);
  }
}

async function signInPasskey(): Promise<void> {
  setBusy(true);
  setStatus('Touch or approve your existing passkey…');
  try {
    if (isStandaloneMode()) {
      await standalonePasskey('assert');
      return;
    }
    const provider = makePasskeyProvider(true);
    const first = await PasskeyKeypair.signAndRecover(provider, recoverMessageBytes(0));
    setStatus('One more passkey approval to recover your unique Sui address…');
    const second = await PasskeyKeypair.signAndRecover(provider, recoverMessageBytes(1));
    const common = findCommonPublicKey(first, second);
    const signer = new PasskeyKeypair(common.toRawBytes(), provider);
    rememberPasskey(signer);
    await helloExtension();
  } finally {
    setBusy(false);
  }
}

function rememberPasskey(signer: PasskeyKeypair): void {
  passkeySigner = signer;
  authMethod = 'passkey';
  const raw = signer.getPublicKey().toRawBytes();
  passkeyPublicKeyB64 = serializePasskeyPublicKey(raw);
  const cred = signer.getCredentialId();
  passkeyCredentialIdB64 = cred ? serializeCredentialId(cred) : undefined;
  const address = signer.getPublicKey().toSuiAddress();
  accounts = [{ address, label: 'Passkey' }];
  walletName = undefined;
}

async function connectWallet(): Promise<void> {
  setBusy(true);
  const detected = renderWalletStatus();
  try {
    if (isStandaloneMode()) {
      await standaloneBraveWallet();
      return;
    }
    if (detected.suiWallets.length === 0) {
      setStatus(detected.status, 'err');
      showChooser(true);
      return;
    }
    setStatus(`Connecting ${detected.suiWallets[0].name}… approve the wallet prompt.`);
    const listed = getWallets().get();
    const wanted = detected.suiWallets[0].name;
    const wallet = listed.find((item) => item.name === wanted) ?? listed.find((item) => {
      const features = (item.features ?? {}) as Record<string, unknown>;
      return 'sui:signTransaction' in features || 'sui:signAndExecuteTransaction' in features;
    });
    if (!wallet) {
      setStatus(detected.status, 'err');
      return;
    }
    standardWallet = wallet as unknown as { features?: Record<string, FeatureFn>; accounts?: unknown; name?: string };
    const connect = feature(standardWallet, ['standard:connect']).connect;
    if (connect) await connect();
    accounts = readAccounts(standardWallet);
    if (accounts.length === 0) throw new Error(`${wallet.name} did not return a Sui account.`);
    authMethod = 'brave-wallet';
    walletName = wallet.name;
    passkeyPublicKeyB64 = undefined;
    passkeyCredentialIdB64 = undefined;
    await helloExtension();
  } finally {
    setBusy(false);
  }
}

async function connectWaap(): Promise<void> {
  setBusy(true);
  setStatus('Opening official WaaP… complete login in the iframe when it appears.');
  showChooser(false);
  try {
    const handle = await initWaapWallet();
    waapWallet = handle;
    accounts = handle.accounts().map((account) => ({ address: account.address, label: account.label ?? 'WaaP Sui' }));
    if (accounts.length === 0) throw new Error('WaaP login did not return a Sui account.');
    authMethod = 'waap';
    walletName = 'WaaP';
    passkeyPublicKeyB64 = undefined;
    passkeyCredentialIdB64 = undefined;
    const evm = handle.evmAddress?.();
    const evmNote = evm ? ` EVM ${evm.slice(0, 8)}… is available for ENS.` : '';
    if (isStandaloneMode()) {
      await standaloneWaap();
      return;
    }
    await helloExtension();
    setStatus(`WaaP connected as ${accounts[0].address.slice(0, 10)}…${evmNote}`, 'ok');
    setBlurb('WaaP holds keys in the official human.tech iframe. EVM signs ENS / EIP-191 / EIP-712; Sui signs USDC send_funds. Nothing is signed until you approve it.');
  } catch (error) {
    showChooser(true);
    throw error;
  } finally {
    setBusy(false);
  }
}

async function bootPublicWaapPage(): Promise<boolean> {
  const page = document.querySelector<HTMLElement>('[data-waap-page]');
  if (!page) return false;
  const status = document.getElementById('waap-status');
  const setPageStatus = (message: string, kind: Status = 'info') => {
    if (status) {
      status.textContent = message;
      status.className = `status ${kind === 'ok' ? 'ok' : kind === 'err' ? 'err' : ''}`;
    }
  };
  const connect = async (evmOnly = false) => {
    setPageStatus('Opening official WaaP… complete login in the iframe when it appears.');
    const handle = evmOnly
      ? await connectWaapMultichain()
      : await initWaapWallet();
    waapWallet = handle;
    const sui = handle.accounts()[0]?.address;
    const evm = handle.evmAddress?.();
    setPageStatus(
      `WaaP connected${sui ? ` · Sui ${sui.slice(0, 10)}…` : ''}${evm ? ` · EVM ${evm.slice(0, 8)}…` : ''}. Nothing is signed until you approve it.`,
      'ok',
    );
    if (page.dataset.waapPage === 'pay' && sui) {
      try {
        const body = {
          to: page.dataset.payTo,
          amount: page.dataset.payAmount,
          memo: page.dataset.payMemo,
          network: page.dataset.payNetwork,
          from: sui,
        };
        const res = await fetch('/api/pay-links/verify', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        const json = await res.json() as { digest?: string; error?: string; ok?: boolean };
        const digestEl = document.getElementById('pay-digest');
        if (json.digest && digestEl) digestEl.textContent = json.digest;
        else if (!res.ok) setPageStatus(json.error ?? 'Could not compute the intent digest.', 'err');
      } catch (error) {
        setPageStatus(error instanceof Error ? error.message : String(error), 'err');
      }
    }
  };
  document.getElementById('btn-waap-connect')?.addEventListener('click', () => {
    void connect(false).catch((error: unknown) => setPageStatus(error instanceof Error ? error.message : String(error), 'err'));
  });
  document.getElementById('btn-waap-evm')?.addEventListener('click', () => {
    void connect(true).catch((error: unknown) => setPageStatus(error instanceof Error ? error.message : String(error), 'err'));
  });
  document.getElementById('btn-copy-link')?.addEventListener('click', () => {
    const link = document.getElementById('btn-copy-link')?.getAttribute('data-link') ?? window.location.href;
    void navigator.clipboard.writeText(link).then(
      () => setPageStatus('Payment link copied.', 'ok'),
      () => setPageStatus('Could not copy the payment link.', 'err'),
    );
  });
  document.getElementById('btn-copy-intent')?.addEventListener('click', () => {
    const digest = document.getElementById('pay-digest')?.textContent?.trim() ?? '';
    const text = digest && digest.startsWith('0x')
      ? digest
      : 'Connect WaaP or open this link in the extension so the payer address can be included in the official intent digest.';
    void navigator.clipboard.writeText(text).then(
      () => setPageStatus('Unsigned intent / digest copied.', 'ok'),
      () => setPageStatus('Could not copy the intent.', 'err'),
    );
  });
  return true;
}

async function resumeForSigning(): Promise<void> {
  const method = params().get('method') ?? '';
  if (method === 'passkey' || params().get('passkeyPublicKeyB64')) {
    const signer = await ensurePasskeySigner();
    accounts = [{ address: signer.getPublicKey().toSuiAddress(), label: 'Passkey' }];
    passkeyPublicKeyB64 = serializePasskeyPublicKey(signer.getPublicKey().toRawBytes());
    await helloExtension();
    return;
  }
  if (method === 'brave-wallet' || method === 'wallet') {
    await connectWallet();
    return;
  }
  if (method === 'waap') {
    await connectWaap();
    return;
  }
  if (method === 'brave-solana') {
    await connectSolana();
    return;
  }
  showChooser(true);
  setStatus('Choose how you want to approve this request.');
}


/** Memory-only Ika user-share seed derived from Brave Solana. Never posted to the extension. */
const ikaSolanaShare: { seed: Uint8Array | null; address?: string } = { seed: null };

export function peekIkaSolanaUserShareSeed(): Uint8Array | null {
  return ikaSolanaShare.seed;
}

async function connectSolana(): Promise<void> {
  setBusy(true);
  try {
    const detected = detectBraveSolana(window);
    const provider = detected.provider;
    if (isStandaloneMode()) {
      await standaloneSolana();
      return;
    }
    if (!provider) {
      throw new Error('Brave Wallet Solana was not found. Open Brave Wallet and enable Solana, then retry.');
    }
    const connected = await connectBraveSolana(provider);
    const derived = await deriveIkaSolanaUserShareSeed(provider, connected.address);
    ikaSolanaShare.seed = derived.seed;
    ikaSolanaShare.address = derived.address;
    const extId = params().get('extId') ?? '';
    const state = params().get('state') ?? '';
    if (!port) {
      port = chrome.runtime.connect(extId, { name: 'auth-bridge' });
      bindPort(port);
    }
    port.postMessage({
      type: 'AUTH_BRIDGE_SOLANA',
      state,
      solanaAddress: derived.address,
      walletName: 'Brave Wallet',
      authMethod: 'brave-solana',
    });
    setStatus(`Brave Solana connected as ${derived.address.slice(0, 8)}… — Ika seed stays in this tab only (${peekIkaSolanaUserShareSeed()?.length ?? 0} bytes).`, 'ok');
    setBlurb('Brave Wallet Solana is paired as an Ika seed-signer. The user-share seed never leaves this tab and is never stored.');
  } finally {
    setBusy(false);
  }
}

function bindChooser(): void {
  document.getElementById('btn-passkey-create')?.addEventListener('click', () => {
    void createPasskey().catch((error: unknown) => setStatus(error instanceof Error ? error.message : String(error), 'err'));
  });
  document.getElementById('btn-passkey-signin')?.addEventListener('click', () => {
    void signInPasskey().catch((error: unknown) => setStatus(error instanceof Error ? error.message : String(error), 'err'));
  });
  document.getElementById('btn-wallet')?.addEventListener('click', () => {
    void connectWallet().catch((error: unknown) => setStatus(error instanceof Error ? error.message : String(error), 'err'));
  });
  document.getElementById('btn-solana')?.addEventListener('click', () => {
    void connectSolana().catch((error: unknown) => setStatus(error instanceof Error ? error.message : String(error), 'err'));
  });
  document.getElementById('btn-waap')?.addEventListener('click', () => {
    void connectWaap().catch((error: unknown) => setStatus(error instanceof Error ? error.message : String(error), 'err'));
  });
}

async function main(): Promise<void> {
  if (await bootPublicWaapPage()) {
    return;
  }

  const action = params().get('action') ?? 'login';

  if (isStandaloneMode()) {
    const alreadySignedIn = await bootStandalone();
    if (alreadySignedIn) return;
    if (action === 'passkey-create') {
      await createPasskey();
      return;
    }
    if (action === 'passkey-signin') {
      await signInPasskey();
      return;
    }
    if (action === 'wallet' || action === 'brave-wallet') {
      await connectWallet();
      return;
    }
    if (action === 'waap') {
      await connectWaap();
      return;
    }
    if (action === 'solana' || action === 'brave-solana') {
      await connectSolana();
      return;
    }
    return;
  }

  bindChooser();
  renderWalletStatus();

  if (action === 'sign') {
    setStatus('Preparing to approve a request…');
    await resumeForSigning();
    return;
  }
  if (action === 'passkey-create') {
    await createPasskey();
    return;
  }
  if (action === 'passkey-signin') {
    await signInPasskey();
    return;
  }
  if (action === 'passkey') {
    showChooser(true);
    setStatus('Create a new Brave passkey or sign in with one you already have on this device.');
    return;
  }
  if (action === 'wallet' || action === 'brave-wallet') {
    await connectWallet();
    if (!authMethod) {
      showChooser(true);
    }
    return;
  }
  if (action === 'waap') {
    await connectWaap();
    return;
  }
  if (action === 'solana' || action === 'brave-solana') {
    await connectSolana();
    return;
  }

  // Default / login / connect: show the chooser. Do not auto-start WaaP.
  showChooser(true);
  setStatus('Choose a sign-in method. Passkeys work in Brave without third-party cookies.');
}

void main().catch((error: unknown) => {
  setStatus(error instanceof Error ? error.message : String(error), 'err');
  showChooser(true);
});
