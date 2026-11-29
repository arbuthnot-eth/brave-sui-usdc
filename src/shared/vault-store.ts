import { getDefaultNetwork, type SuiNetwork } from './config';
import type { StoredVaultState } from './vault';

const prefix = 'sui-usdc:vault:';

export function vaultStorageKey(owner: string, network: SuiNetwork): string {
  return `${prefix}${network}:${owner.toLowerCase()}`;
}

export async function loadVaultState(owner: string, network: SuiNetwork): Promise<StoredVaultState | null> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return null;
  const key = vaultStorageKey(owner, network);
  const bag = await chrome.storage.local.get(key);
  const value = bag[key];
  return value && typeof value === 'object' ? (value as StoredVaultState) : null;
}

export async function saveVaultState(state: StoredVaultState): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return;
  await chrome.storage.local.set({ [vaultStorageKey(state.owner, state.network)]: state });
}

export async function clearVaultState(owner: string, network = getDefaultNetwork()): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return;
  await chrome.storage.local.remove(vaultStorageKey(owner, network));
}

export async function getOrCreateVaultWrappingKey(vaultId: string): Promise<CryptoKey> {
  const storageKey = `sui-usdc:vault-wrap:${vaultId}`;
  let raw: Uint8Array | undefined;
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    const bag = await chrome.storage.local.get(storageKey);
    const stored = bag[storageKey];
    if (typeof stored === 'string') {
      raw = Uint8Array.from(atob(stored), (c) => c.charCodeAt(0));
    }
  }
  if (!raw) {
    raw = crypto.getRandomValues(new Uint8Array(32));
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await chrome.storage.local.set({ [storageKey]: btoa(String.fromCharCode(...raw)) });
    }
  }
  return crypto.subtle.importKey('raw', raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function localEncrypt(data: Uint8Array, key: CryptoKey): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer));
  const out = new Uint8Array(4 + iv.length + cipher.length);
  out.set(new TextEncoder().encode('LOC1'), 0);
  out.set(iv, 4);
  out.set(cipher, 16);
  return out;
}

export async function localDecrypt(payload: Uint8Array, key: CryptoKey): Promise<Uint8Array> {
  const magic = new TextDecoder().decode(payload.slice(0, 4));
  if (magic !== 'LOC1') throw new Error('Not a local vault envelope.');
  const iv = payload.slice(4, 16);
  const cipher = payload.slice(16);
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher.buffer.slice(cipher.byteOffset, cipher.byteOffset + cipher.byteLength) as ArrayBuffer));
}

export function isLocalEnvelope(payload: Uint8Array): boolean {
  return new TextDecoder().decode(payload.slice(0, 4)) === 'LOC1';
}
