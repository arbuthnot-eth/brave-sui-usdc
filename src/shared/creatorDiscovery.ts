/**
 * Discover a creator's zero-fee USDC payment identity from a page:
 *   <meta name="brave-usdc-recipient" content="vitalik.eth">
 *   <meta name="brave-usdc-amounts" content="0.10,0.50,1.00">
 * plus HTTP 402 / x402 Payment Required metadata.
 */
import { validateNameForDisplay, type NameDisplayResult } from './name-guard';
import { looksLikeSuins } from './usdc';
import { X402_PAYMENT_REQUIRED_HEADER } from './x402';

export const BRAVE_USDC_RECIPIENT_META = 'brave-usdc-recipient';
export const BRAVE_USDC_AMOUNTS_META = 'brave-usdc-amounts';
export const BRAVE_USDC_RECIPIENT_ADDRESS_META = 'brave-usdc-recipient-address';
export const DEFAULT_TIP_AMOUNTS = ['0.05', '0.25', '1.00'] as const;

export type CreatorSource = 'meta' | 'x402' | 'both';

export type CreatorDiscovery = {
  recipientInput: string;
  recipientAddress?: string;
  amounts: string[];
  source: CreatorSource;
  nameGuard: NameDisplayResult | null;
  memo?: string;
  pageUrl?: string;
  title?: string;
};

const NAME_LIKE = /[.@/]/;

export function parseAmountList(raw: string | undefined, fallback: readonly string[] = DEFAULT_TIP_AMOUNTS): string[] {
  if (!raw || !raw.trim()) return [...fallback];
  const parts = raw.split(/[,\s]+/).map((p) => p.trim()).filter(Boolean);
  const ok = parts.filter((p) => /^\d+(\.\d{1,6})?$/.test(p) && Number(p) > 0);
  return ok.length > 0 ? ok : [...fallback];
}

export function looksLikeRecipientInput(value: string): boolean {
  const t = value.trim();
  if (!t) return false;
  if (/^0x[0-9a-fA-F]+$/.test(t) || /^[0-9a-fA-F]{64}$/.test(t)) return true;
  return NAME_LIKE.test(t) || looksLikeSuins(t);
}

type HtmlSource = string | { querySelector: (selector: string) => { getAttribute: (name: string) => string | null } | null };

function metaContent(source: HtmlSource, name: string): string | undefined {
  if (typeof source !== 'string' && typeof source.querySelector === 'function') {
    const el = source.querySelector(`meta[name="${name}"]`);
    const content = el?.getAttribute('content')?.trim();
    return content || undefined;
  }
  const html = String(source);
  const tag = html.match(new RegExp(`<meta\\s+[^>]*name=["']${name}["'][^>]*>`, 'i'))?.[0]
    ?? html.match(new RegExp(`<meta\\s+[^>]*content=(["'])[\\s\\S]*?\\1[^>]*name=["']${name}["'][^>]*>`, 'i'))?.[0];
  if (!tag) return undefined;
  const quoted = tag.match(/content=(["'])([\s\S]*?)\1/i);
  const value = (quoted?.[2] ?? '').trim();
  return value || undefined;
}

function parseX402Recipient(headers: Headers | Record<string, string> | undefined, html?: string): { recipient?: string; amount?: string } {
  if (!headers && !html) return {};
  const get = (key: string): string | undefined => {
    if (!headers) return undefined;
    if (typeof Headers !== 'undefined' && headers instanceof Headers) {
      return headers.get(key) ?? headers.get(key.toLowerCase()) ?? undefined;
    }
    const rec = headers as Record<string, string>;
    const found = Object.entries(rec).find(([k]) => k.toLowerCase() === key.toLowerCase());
    return found?.[1];
  };
  const raw = get(X402_PAYMENT_REQUIRED_HEADER) || get('Payment-Required') || metaContent(html ?? '', 'x402-payment-required');
  if (!raw) {
    const recipient = metaContent(html ?? '', 'x402-pay-to') ?? metaContent(html ?? '', 'x402-recipient');
    const amount = metaContent(html ?? '', 'x402-price') ?? metaContent(html ?? '', 'x402-amount');
    return { recipient, amount };
  }
  try {
    const json = raw.trim().startsWith('{') ? raw : atob(raw);
    const parsed = JSON.parse(json) as {
      accepts?: Array<{ payTo?: string; maxAmountRequired?: string; extra?: { payTo?: string } }>;
      payTo?: string;
      maxAmountRequired?: string;
    };
    const accept = parsed.accepts?.[0];
    const recipient = accept?.payTo ?? accept?.extra?.payTo ?? parsed.payTo;
    let amount = accept?.maxAmountRequired ?? parsed.maxAmountRequired;
    // x402 amounts are often base units; if it's a large integer, leave the raw
    // human amounts to meta tags. Only treat values with a decimal as display USDC.
    if (amount && !amount.includes('.')) amount = undefined;
    return { recipient, amount };
  } catch {
    return {};
  }
}

export function discoverCreatorFromHtml(
  html: string,
  opts?: { headers?: Headers | Record<string, string>; pageUrl?: string },
): CreatorDiscovery | null {
  const metaRecipient = metaContent(html, BRAVE_USDC_RECIPIENT_META);
  const metaAddress = metaContent(html, BRAVE_USDC_RECIPIENT_ADDRESS_META);
  const metaAmounts = metaContent(html, BRAVE_USDC_AMOUNTS_META);
  const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  const x402 = parseX402Recipient(opts?.headers, html);
  const recipientInput = (metaRecipient || x402.recipient || '').trim();
  if (!recipientInput || !looksLikeRecipientInput(recipientInput)) return null;
  const source: CreatorSource = metaRecipient && x402.recipient ? 'both' : metaRecipient ? 'meta' : 'x402';
  const amounts = parseAmountList(metaAmounts ?? x402.amount);
  const isName = !recipientInput.startsWith('0x') && !/^[0-9a-fA-F]{64}$/.test(recipientInput);
  return {
    recipientInput,
    recipientAddress: metaAddress,
    amounts,
    source,
    nameGuard: isName ? validateNameForDisplay(recipientInput) : null,
    pageUrl: opts?.pageUrl,
    title: titleMatch?.[1]?.trim(),
  };
}

export function discoverCreatorFromDocument(doc: {
  documentElement?: { outerHTML?: string };
  location?: { href?: string };
}): CreatorDiscovery | null {
  return discoverCreatorFromHtml(doc.documentElement?.outerHTML ?? '', {
    pageUrl: doc.location?.href,
  });
}

export function isSafeCreatorDiscovery(discovery: CreatorDiscovery): boolean {
  if (discovery.nameGuard && discovery.nameGuard.status === 'rejected') return false;
  return looksLikeRecipientInput(discovery.recipientInput);
}


/** Prefer a real http(s) tab over an extension popup/side-panel window. */
export function pickActiveHttpTab<T extends { id?: number; url?: string }>(
  tabs: Array<T | undefined | null>,
): T | undefined {
  return tabs.find((tab): tab is T => Boolean(tab && tab.id != null && tab.url && /^https?:/i.test(tab.url)));
}

export function creatorDiscoveryFromSnapshot(input: {
  html?: string;
  url?: string;
  title?: string;
}): CreatorDiscovery | null {
  const discovered = discoverCreatorFromHtml(input.html ?? '', { pageUrl: input.url });
  if (!discovered || !isSafeCreatorDiscovery(discovered)) return null;
  if (input.title && !discovered.title) return { ...discovered, title: input.title };
  return discovered;
}
