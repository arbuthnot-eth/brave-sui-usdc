/**
 * Injected into https pages so Sui dapps discover this wallet via
 * @mysten/wallet-standard / EIP-6963-style Wallet Standard events.
 *
 * The signing key never enters this page. Requests are posted to the
 * content script, then the extension background / WaaP offscreen document.
 */
import {
  registerWallet,
  ReadonlyWalletAccount,
  type IdentifierArray,
  type Wallet,
  type WalletAccount,
  type WalletIcon,
  type WalletVersion,
} from '@mysten/wallet-standard';
import { CHANNEL_CONTENT, CHANNEL_INPAGE, type ExtRequest, type ExtResponse } from '../shared/messages';
import { WALLET_NAME, WALLET_VERSION } from '../shared/config';

const SUI_CHAINS = ['sui:mainnet', 'sui:testnet'] as const;

let requestId = 1;
function call(request: ExtRequest, timeoutMs = 180_000): Promise<unknown> {
  const id = requestId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      window.removeEventListener('message', onMessage);
      reject(new Error('Wallet request timed out.'));
    }, timeoutMs);
    function onMessage(event: MessageEvent) {
      if (event.source !== window) return;
      const data = event.data as { channel?: string; id?: number; response?: ExtResponse };
      if (data?.channel !== CHANNEL_CONTENT || data.id !== id) return;
      clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      if (!data.response || !data.response.ok) {
        reject(new Error(data.response?.error ?? 'Wallet request failed.'));
        return;
      }
      resolve(data.response.data);
    }
    window.addEventListener('message', onMessage);
    window.postMessage({ channel: CHANNEL_INPAGE, id, request }, '*');
  });
}

function toAccount(address: string): WalletAccount {
  return new ReadonlyWalletAccount({
    address,
    publicKey: new Uint8Array(),
    chains: SUI_CHAINS as unknown as IdentifierArray,
    features: [
      'sui:signTransaction',
      'sui:signAndExecuteTransaction',
      'sui:signPersonalMessage',
    ],
  });
}

const listeners = new Set<(...args: unknown[]) => void>();

function iconFromExtension(): WalletIcon {
  try {
    // inpage cannot read chrome.runtime.getURL unless the content script set it
    const url = document.documentElement.getAttribute('data-sui-usdc-icon');
    if (url && url.startsWith('data:')) return url as WalletIcon;
  } catch {
    /* ignore */
  }
  // Tiny 16x16 PNG (blue tile) as a data URI fallback.
  return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAADUlEQVR4nGNgYPgPAAEDAQH5hQ7dAAAAAElFTkSuQmCC' as WalletIcon;
}

class SuiUsdcWallet implements Wallet {
  readonly #name = WALLET_NAME;
  readonly #version = WALLET_VERSION as WalletVersion;
  readonly #icon = iconFromExtension();
  readonly #chains = SUI_CHAINS as unknown as IdentifierArray;
  #accounts: WalletAccount[] = [];

  get version() { return this.#version; }
  get name() { return this.#name; }
  get icon() { return this.#icon; }
  get chains() { return this.#chains; }
  get accounts() { return this.#accounts; }
  get features() {
    const self = this;
    return {
      'standard:connect': {
        version: '1.0.0' as const,
        connect: async () => {
          const result = (await call({ type: 'DAPP_CONNECT' })) as { accounts?: string[]; address?: string };
          const addresses = result.accounts ?? (result.address ? [result.address] : []);
          self.#accounts = addresses.map(toAccount);
          self.#emit();
          return { accounts: self.#accounts };
        },
      },
      'standard:disconnect': {
        version: '1.0.0' as const,
        disconnect: async () => {
          await call({ type: 'DAPP_DISCONNECT' });
          self.#accounts = [];
          self.#emit();
        },
      },
      'standard:events': {
        version: '1.0.0' as const,
        on: (event: string, listener: (...args: unknown[]) => void) => {
          if (event === 'change') listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      'sui:signTransaction': {
        version: '2.0.0' as const,
        signTransaction: async (input: { transaction?: string; transactionBlock?: string; account?: WalletAccount }) => {
          const transactionBlock = String(input.transaction ?? input.transactionBlock ?? '');
          return call({
            type: 'DAPP_SIGN_TRANSACTION',
            transactionBlock,
            account: input.account?.address,
          });
        },
      },
      'sui:signAndExecuteTransaction': {
        version: '2.0.0' as const,
        signAndExecuteTransaction: async (input: { transaction?: string; transactionBlock?: string; account?: WalletAccount }) => {
          const transactionBlock = String(input.transaction ?? input.transactionBlock ?? '');
          return call({
            type: 'DAPP_SIGN_AND_EXECUTE',
            transactionBlock,
            account: input.account?.address,
          });
        },
      },
      'sui:signPersonalMessage': {
        version: '1.1.0' as const,
        signPersonalMessage: async (input: { message: Uint8Array | string; account?: WalletAccount }) => {
          const message = typeof input.message === 'string'
            ? input.message
            : btoa(String.fromCharCode(...Array.from(input.message)));
          return call({
            type: 'DAPP_SIGN_PERSONAL_MESSAGE',
            message,
            account: input.account?.address,
          });
        },
      },
    };
  }

  #emit() {
    for (const listener of listeners) {
      listener({ accounts: this.#accounts, chains: this.#chains });
    }
  }
}

registerWallet(new SuiUsdcWallet());
