import { DEFAULT_BRIDGE_URL, type SuiNetwork, trimTrailingSlash } from './config';
import { inspectGaslessUsdcTx, type InspectPreview, type InspectResult } from './tx-inspect';
import { validateNameForDisplay } from './name-guard';
import { parseUsdc } from './usdc';

export type PayLinkParams = {
  to: string;
  amount: string;
  memo?: string;
  network?: SuiNetwork;
  from?: string;
};

export function buildPayLink(params: PayLinkParams, origin = DEFAULT_BRIDGE_URL): string {
  const url = new URL('/pay', `${trimTrailingSlash(origin)}/`);
  url.searchParams.set('to', params.to.trim());
  url.searchParams.set('amount', params.amount.trim());
  if (params.memo?.trim()) url.searchParams.set('memo', params.memo.trim());
  url.searchParams.set('network', params.network === 'testnet' ? 'testnet' : 'mainnet');
  if (params.from?.trim()) url.searchParams.set('from', params.from.trim());
  return url.toString();
}

export function parsePayLinkInput(input: {
  to?: unknown;
  amount?: unknown;
  memo?: unknown;
  network?: unknown;
  from?: unknown;
  sender?: unknown;
  recipient?: unknown;
}): PayLinkParams {
  const to = String(input.to ?? input.recipient ?? '').trim();
  const amount = String(input.amount ?? '').trim();
  if (!to) throw new Error('A recipient is required.');
  if (!amount) throw new Error('An amount is required.');
  parseUsdc(amount); // throws on malformed amounts
  const memo = String(input.memo ?? '').trim() || undefined;
  if (memo && memo.length > 200) throw new Error('Memo must be 200 characters or fewer.');
  const network = input.network === 'testnet' ? 'testnet' : 'mainnet';
  const from = String(input.from ?? input.sender ?? '').trim() || undefined;
  return { to, amount, memo, network, from };
}

export type PayLinkVerification = {
  ok: true;
  params: PayLinkParams;
  url: string;
  preview?: InspectPreview;
  digest?: string;
  nameGuard: ReturnType<typeof validateNameForDisplay> | null;
} | {
  ok: false;
  error: string;
  code?: string;
};

export function verifyPayLink(
  input: PayLinkParams,
  opts?: { origin?: string; recipientAddress?: string; knownAddresses?: string[] },
): PayLinkVerification {
  const isName = !input.to.startsWith('0x') && !/^[0-9a-fA-F]{64}$/.test(input.to);
  const nameGuard = isName ? validateNameForDisplay(input.to) : null;
  if (nameGuard?.status === 'rejected') {
    return { ok: false, error: `Recipient name rejected: ${nameGuard.reason.replace(/-/g, ' ')}.`, code: 'NAME_REJECTED' };
  }
  const url = buildPayLink(input, opts?.origin);
  if (!input.from) {
    return { ok: true, params: input, url, nameGuard };
  }
  const inspected: InspectResult = inspectGaslessUsdcTx({
    sender: input.from,
    recipient: input.to,
    recipientAddress: opts?.recipientAddress ?? (/^0x/i.test(input.to) ? input.to : undefined),
    amount: input.amount,
    network: input.network,
    rejectSelfTransfer: true,
    knownAddresses: opts?.knownAddresses,
  });
  if (!inspected.ok) {
    return { ok: false, error: inspected.error, code: inspected.code };
  }
  return {
    ok: true,
    params: input,
    url,
    preview: inspected.preview,
    digest: inspected.preview.digest,
    nameGuard,
  };
}
