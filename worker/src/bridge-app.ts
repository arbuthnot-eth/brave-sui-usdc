/**
 * Browser entry for the HTTPS auth bridge (also served at /waap-bridge).
 *
 * Passkeys and Wallet Standard wallets require this real https:// origin:
 * WebAuthn uses location.hostname as the rpId, and Brave injects providers here.
 *
 * WaaP stays as a third option. initWaaPSui + standard:connect matches
 * src/shared/waap.ts / passki, but it is started only on a user click.
 * Auto-starting WaaP on page load was a likely contributor to
 * `Wallet ping timed out.` (iframe handshake without a gesture, plus
 * third-party cookie restrictions on waap.xyz).
 */
import { initWaaPSui } from '@human.tech/waap-sdk';
import {
  BrowserPasskeyProvider,
  findCommonPublicKey,
  PasskeyKeypair,
} from '@mysten/sui/keypairs/passkey';
import { getWallets } from '@mysten/wallet-standard';
import type { AuthMethod } from '../../src/shared/auth';
import { detectWalletEnvironment, type BraveWalletDetection } from '../../src/shared/brave-wallet';
import { connectBraveSolana, deriveIkaSolanaUserShareSeed, detectBraveSolana } from '../../src/shared/brave-solana';
import { base64ToBytes, bytesToBase64 } from '../../src/shared/encoding';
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

function staging(): boolean {
  return params().get('staging') === 'true' || params().get('useStaging') === 'true';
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
let waapWallet: { features?: Record<string, FeatureFn>; accounts?: unknown } | null = null;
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
        const disconnect = feature(waapWallet, ['standard:disconnect']).disconnect;
        if (disconnect) await disconnect();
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
  const wallet = standardWallet ?? waapWallet;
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
  const wallet = standardWallet ?? waapWallet;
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
  const wallet = standardWallet ?? waapWallet;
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
  setStatus('Opening WaaP… complete social login in the iframe when it appears.');
  showChooser(false);
  try {
    const raw = await initWaaPSui({
      useStaging: staging(),
      config: {
        styles: { darkMode: true },
        authenticationMethods: ['social', 'email', 'phone'],
        allowedSocials: ['twitter', 'google', 'discord', 'github'],
      },
    });
    waapWallet = raw as unknown as { features?: Record<string, FeatureFn>; accounts?: unknown };
    const connect = feature(waapWallet, ['standard:connect']).connect;
    if (!connect) throw new Error('WaaP wallet is missing standard:connect.');
    setStatus('Complete social login in WaaP…');
    await connect();
    accounts = readAccounts(waapWallet);
    if (accounts.length === 0) throw new Error('WaaP login did not return a Sui account.');
    authMethod = 'waap';
    walletName = undefined;
    passkeyPublicKeyB64 = undefined;
    passkeyCredentialIdB64 = undefined;
    await helloExtension();
  } catch (error) {
    showChooser(true);
    throw error;
  } finally {
    setBusy(false);
  }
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
  const extId = params().get('extId') ?? '';
  const state = params().get('state') ?? '';
  const action = params().get('action') ?? 'login';

  if (!extId || !state) {
    setStatus('Open this page from the Sui USDC extension (it supplies a one-time login state).', 'err');
    return;
  }
  if (typeof chrome === 'undefined' || !chrome.runtime?.connect) {
    setStatus('The Sui USDC extension is not installed in this browser, or this origin is not listed in externally_connectable.', 'err');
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
