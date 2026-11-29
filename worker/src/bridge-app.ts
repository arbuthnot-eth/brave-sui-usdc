/**
 * Browser entry for the HTTPS WaaP bridge.
 *
 * Why this page exists: @human.tech/waap-sdk WalletMessageManager.pingIframe()
 * posts a Silk "ready" notification to the waap.xyz iframe (targetOrigin
 * https://waap.xyz or https://staging.waap.xyz) and waits 10s for a "ready"
 * reply. The iframe does not complete that handshake when the parent origin
 * is chrome-extension://…, which surfaces as `Wallet ping timed out.`
 * This page is a real https:// (or localhost) origin, so the ping succeeds.
 *
 * After login it opens a chrome.runtime port to the extension
 * (externally_connectable) and handles sign requests. The one-time `state`
 * query param must match the nonce the extension stored, or the background
 * script rejects the connection.
 */
import { initWaaPSui } from '@human.tech/waap-sdk';

type Status = 'info' | 'ok' | 'err';

function setStatus(message: string, kind: Status = 'info'): void {
  const el = document.getElementById('status');
  if (!el) return;
  el.textContent = message;
  el.className = `status ${kind}`;
}

function params(): URLSearchParams {
  return new URLSearchParams(window.location.search);
}

function staging(): boolean {
  return params().get('staging') === 'true' || params().get('useStaging') === 'true';
}

interface WaapAccount {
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

function feature(wallet: { features?: Record<string, FeatureFn> }, names: string[]): FeatureFn {
  const features = wallet.features ?? {};
  for (const name of names) {
    if (features[name]) return features[name];
  }
  return {};
}

function readAccounts(wallet: { accounts?: unknown }): WaapAccount[] {
  const raw = wallet.accounts;
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && 'get' in (raw as object)
      ? Array.from((raw as { get?: () => unknown[] }).get?.() ?? [])
      : [];
  const accounts: WaapAccount[] = [];
  for (const item of list) {
    const rec = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
    const address = String(rec.address ?? rec.suiAddress ?? '');
    if (!address) continue;
    accounts.push({ address, label: rec.label ? String(rec.label) : undefined });
  }
  return accounts;
}

function toBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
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

  setStatus('Opening WaaP… complete social login in the iframe when it appears.');
  const raw = await initWaaPSui({
    useStaging: staging(),
    config: {
      styles: { darkMode: true },
      authenticationMethods: ['social', 'email', 'phone'],
      allowedSocials: ['twitter', 'google', 'discord', 'github'],
    },
  });
  const wallet = raw as unknown as { features?: Record<string, FeatureFn>; accounts?: unknown };

  if (action === 'login' || action === 'connect' || action === 'sign') {
    const connect = feature(wallet, ['standard:connect']).connect;
    if (!connect) throw new Error('WaaP wallet is missing standard:connect.');
    setStatus('Complete social login in WaaP…');
    await connect();
  }

  const accounts = readAccounts(wallet);
  if (accounts.length === 0) {
    throw new Error('WaaP login did not return a Sui account.');
  }
  setStatus(`Signed in as ${accounts[0].address.slice(0, 10)}… Relaying to the extension.`, 'ok');

  const port = chrome.runtime.connect(extId, { name: 'waap-bridge' });
  port.postMessage({ type: 'WAAP_BRIDGE_HELLO', state, accounts });

  port.onMessage.addListener((message: {
    type?: string;
    requestId?: string;
    txBytesB64?: string;
    messageB64?: string;
  }) => {
    void (async () => {
      const requestId = message.requestId ?? '';
      try {
        if (message.type === 'PING') {
          port.postMessage({ type: 'WAAP_BRIDGE_RESULT', requestId, ok: true, data: { ready: true, accounts } });
          return;
        }
        if (message.type === 'DISCONNECT') {
          const disconnect = feature(wallet, ['standard:disconnect']).disconnect;
          if (disconnect) await disconnect();
          port.postMessage({ type: 'WAAP_BRIDGE_RESULT', requestId, ok: true, data: { disconnected: true } });
          return;
        }
        if (message.type === 'SIGN_TRANSACTION') {
          const fn = feature(wallet, ['sui:signTransaction', 'sui:signTransactionBlock']).signTransaction
            ?? (feature(wallet, ['sui:signTransactionBlock']) as { signTransactionBlock?: FeatureFn['signTransaction'] }).signTransactionBlock;
          if (!fn) throw new Error('WaaP does not expose sui:signTransaction.');
          const bytes = toBytes(message.txBytesB64 ?? '');
          const result = asRecord(await fn({ transaction: bytes, transactionBlock: bytes }));
          port.postMessage({ type: 'WAAP_BRIDGE_RESULT', requestId, ok: true, data: result });
          return;
        }
        if (message.type === 'SIGN_AND_EXECUTE') {
          const feat = feature(wallet, ['sui:signAndExecuteTransaction', 'sui:signAndExecuteTransactionBlock']);
          const fn = feat.signAndExecuteTransaction
            ?? (feat as { signAndExecuteTransactionBlock?: FeatureFn['signAndExecuteTransaction'] }).signAndExecuteTransactionBlock;
          if (!fn) throw new Error('WaaP does not expose sui:signAndExecuteTransaction.');
          const bytes = toBytes(message.txBytesB64 ?? '');
          const result = asRecord(await fn({ transaction: bytes, transactionBlock: bytes }));
          port.postMessage({ type: 'WAAP_BRIDGE_RESULT', requestId, ok: true, data: result });
          return;
        }
        if (message.type === 'SIGN_PERSONAL_MESSAGE') {
          const feat = feature(wallet, ['sui:signPersonalMessage', 'sui:signMessage']);
          const fn = feat.signPersonalMessage ?? feat.signMessage;
          if (!fn) throw new Error('WaaP does not expose sui:signPersonalMessage.');
          const result = asRecord(await fn({ message: toBytes(message.messageB64 ?? '') }));
          port.postMessage({ type: 'WAAP_BRIDGE_RESULT', requestId, ok: true, data: result });
          return;
        }
        throw new Error(`Unknown bridge request: ${message.type}`);
      } catch (error) {
        port.postMessage({
          type: 'WAAP_BRIDGE_RESULT',
          requestId,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();
  });

  port.onDisconnect.addListener(() => {
    setStatus('Disconnected from the extension. You can close this tab.', 'info');
  });

  setStatus(`Connected. Keep this tab open to approve sends. Signed in as ${accounts[0].address.slice(0, 10)}…`, 'ok');
}

void main().catch((error: unknown) => {
  setStatus(error instanceof Error ? error.message : String(error), 'err');
});
