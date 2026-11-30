import { getConfiguredBridgeUrl, getSponsorUrl, EXPLORER_TX, usdcType, type SuiNetwork } from './config';
import { loadDenyList } from './denylist';
import { buildUsdcTransfer, buildUsdcTransferFromCoins, supportsProtocolGasless, txHasBalanceHelper } from './gasless';
import { requestSponsor } from './sponsor';
import { getSuiGrpcClient } from './sui-clients';
import { resolveRecipient } from './suins';
import { checkRecipientAllowed, parseUsdc, validateSendAmount } from './usdc';
import type { SendResult } from './messages';

function asBigInt(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return BigInt(Math.trunc(value));
  if (typeof value === 'string' && value.length > 0) return BigInt(value);
  return 0n;
}

export async function fetchUsdcBalance(address: string, network: SuiNetwork): Promise<{ units: bigint; coinIds: string[] }> {
  const client = getSuiGrpcClient(network);
  const coinType = usdcType(network);
  const balanceRes = await client.getBalance({ owner: address, coinType });
  const units =
    asBigInt(balanceRes.balance?.balance) ||
    asBigInt(balanceRes.balance?.addressBalance) + asBigInt(balanceRes.balance?.coinBalance);

  const coinsRes = await client.listCoins({ owner: address, coinType, limit: 50 });
  const coinIds = (coinsRes.objects ?? []).map((c) => c.objectId).filter(Boolean);

  return { units, coinIds };
}

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export async function sendUsdc(opts: {
  network: SuiNetwork;
  sender: string;
  recipientInput: string;
  amount: string;
  signAndExecute: (txBytes: Uint8Array) => Promise<{ digest: string }>;
  signTransaction: (txBytes: Uint8Array) => Promise<{ signature: string }>;
  workerBaseUrl?: string;
}): Promise<SendResult> {
  const denyList = await loadDenyList();
  const resolved = await resolveRecipient(opts.recipientInput, opts.network, {
    workerBaseUrl: opts.workerBaseUrl ?? getConfiguredBridgeUrl(),
  });
  const recipient = checkRecipientAllowed({
    recipient: resolved,
    sender: opts.sender,
    denyList,
  });
  const { units: balance, coinIds } = await fetchUsdcBalance(opts.sender, opts.network);
  const amount = parseUsdc(opts.amount);
  validateSendAmount(amount, balance);

  const preferGasless = supportsProtocolGasless(opts.network) && txHasBalanceHelper();
  const built = preferGasless
    ? buildUsdcTransfer({ network: opts.network, sender: opts.sender, recipient, amount })
    : buildUsdcTransferFromCoins({ network: opts.network, sender: opts.sender, recipient, amount, coinIds });

  const client = getSuiGrpcClient(opts.network);
  const bytes = await built.transaction.build({ client });

  if (built.gasless) {
    const executed = await opts.signAndExecute(bytes);
    return {
      digest: executed.digest,
      explorerUrl: EXPLORER_TX[opts.network](executed.digest),
      gasless: true,
    };
  }

  const sponsorUrl = getSponsorUrl();
  if (sponsorUrl) {
    await opts.signTransaction(bytes);
    const sponsored = await requestSponsor(sponsorUrl, {
      transactionBlockB64: toBase64(bytes),
      sender: opts.sender,
      network: opts.network,
    });
    if (sponsored.digest) {
      return {
        digest: sponsored.digest,
        explorerUrl: EXPLORER_TX[opts.network](sponsored.digest),
        gasless: false,
        sponsored: true,
      };
    }
  }

  const executed = await opts.signAndExecute(bytes);
  return {
    digest: executed.digest,
    explorerUrl: EXPLORER_TX[opts.network](executed.digest),
    gasless: false,
    sponsored: Boolean(sponsorUrl),
  };
}
