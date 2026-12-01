import { discoverCreatorFromHtml, type CreatorDiscovery } from '../../src/shared/creatorDiscovery';
import { assertSafeHttpsUrl, assertSafeRedirect, UnsafeUrlError } from '../../src/shared/safe-https';
import { buildPayLink, parsePayLinkInput, verifyPayLink, type PayLinkVerification } from '../../src/shared/pay-link';
import { qrSvg } from '../../src/shared/qr';
import { formatUsdcAmount, parseUsdc } from '../../src/shared/usdc';
import { handleEnsLookup } from './lookup';
import { handleMvrResolve } from './mvr';

const MAX_HTML_BYTES = 512_000;
const DEMO_RECIPIENT = 'vitalik.eth';
const DEMO_AMOUNTS = '0.10,0.50,1.00';

export class PublicPageError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'PublicPageError';
  }
}

const CSS = `
:root { color-scheme: dark; --bg:#070b14; --card:#161e2e; --line:rgba(255,255,255,.08); --text:#f6f7fb; --muted:#8d95a8; --usdc:#2775ca; --mint:#3ee0b0; --danger:#ff6b7a; }
*{box-sizing:border-box}
body{margin:0;min-height:100vh;font-family:"Segoe UI","SF Pro Display",system-ui,sans-serif;background:radial-gradient(1200px 400px at 50% -10%,rgba(39,117,202,.28),transparent 60%),var(--bg);color:var(--text)}
.wrap{max-width:720px;margin:0 auto;padding:32px 20px 64px}
.card{background:var(--card);border:1px solid var(--line);border-radius:24px;padding:28px 24px;box-shadow:0 18px 50px rgba(0,0,0,.35)}
h1{margin:0 0 8px;font-size:28px;letter-spacing:-.03em}
h2{margin:24px 0 8px;font-size:18px}
p{color:var(--muted);line-height:1.6;font-size:15px}
.badge{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;background:rgba(62,224,176,.14);color:var(--mint);font-size:12px;font-weight:650}
.row{display:grid;grid-template-columns:120px minmax(0,1fr);gap:8px;padding:10px 0;border-top:1px solid var(--line);font-size:14px}
.row:first-of-type{border-top:0}
.row > :last-child{min-width:0;overflow-wrap:anywhere;word-break:break-all}
.label{color:var(--muted);font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;padding-top:3px}
.mono,strong{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;overflow-wrap:anywhere;word-break:break-all}
strong{font-family:inherit;font-size:inherit}
.tips{display:flex;flex-wrap:wrap;gap:8px;margin:16px 0}
button,.btn{font:inherit;cursor:pointer;border:0;border-radius:16px;padding:12px 14px;font-weight:650;color:#fff;background:linear-gradient(180deg,#3d8ee0,#2775ca)}
button.secondary,.btn-secondary{background:#101826;border:1px solid var(--line);color:var(--text)}
.qr{width:200px;height:200px;background:#fff;border-radius:16px;padding:8px;margin:12px 0}
.qr svg{width:100%;height:100%;display:block}
.actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:16px}
.status{margin-top:14px;font-size:14px}
.ok{color:var(--mint)}
.err{color:var(--danger)}
article p{color:#c5cad6}
`;

function page(title: string, body: string, extraHead = ''): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  ${extraHead}
  <style>${CSS}</style>
</head>
<body>
  <div class="wrap">${body}</div>
  <script type="module" src="/bridge.js"></script>
</body>
</html>`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
}


export function samePayRecipient(to: string, address?: string): boolean {
  return Boolean(address && address.trim().toLowerCase() === to.trim().toLowerCase());
}

export function payRecipientHtml(to: string, address?: string, nameStatus?: string): string {
  const primary = `<strong>${escapeHtml(to)}</strong>`;
  const secondary = address && !samePayRecipient(to, address)
    ? `<div class="mono">${escapeHtml(address)}</div>`
    : '';
  const status = nameStatus ? `<div>${escapeHtml(nameStatus)}</div>` : '';
  return `${primary}${secondary}${status}`;
}

export function creatorDemoHtml(origin: string): string {
  const payExample = buildPayLink({ to: DEMO_RECIPIENT, amount: '0.50', memo: 'Thanks for the essay', network: 'mainnet' }, origin);
  const x402 = JSON.stringify({
    x402Version: 1,
    scheme: 'exact',
    accepts: [{ payTo: DEMO_RECIPIENT, maxAmountRequired: '0.10' }],
  });
  const head = `
  <meta name="brave-usdc-recipient" content="${DEMO_RECIPIENT}" />
  <meta name="brave-usdc-amounts" content="${DEMO_AMOUNTS}" />
  <meta name="x402-payment-required" content='${x402}' />
  <meta name="x402-price" content="0.10" />`;
  const body = `
    <div class="card" data-waap-page="creator">
      <span class="badge">Atlas · Zero-fee Circle USDC (iUSD) · Gas Sponsored</span>
      <h1>A letter from the open web</h1>
      <p>This is a live Atlas creator demo on the Cloudflare Edge Plane. The page declares a payment identity with standard HTML meta tags — no tracker, no banner network, no BAT popup. A privacy-preserving browser wallet can discover <strong>${DEMO_RECIPIENT}</strong>, run anti-spoofing checks, and offer a 1-tap micro-tip. Unlocking the rest of the essay is an <code>x402</code> pay-per-read of 0.10 USDC, settled as <code>0x2::balance::send_funds</code> with a $0.00 network fee.</p>
      <article>
        <p>Creator economies should not require a platform cut or a new token. If you can resolve a name to a canonical Sui address and a human can approve an exact USDC amount, tipping is just a payment link with a conscience.</p>
        <p>Open this page in the Brave Shield Agents extension to see the micro-tip bar, or use WaaP below to attach a human-verified EVM / Sui identity. Nothing is signed until you approve it.</p>
      </article>
      <h2>1-tap micro-tips</h2>
      <div class="tips" id="tip-buttons">
        ${DEMO_AMOUNTS.split(',').map((a) => `<button type="button" class="tip" data-amount="${a}">$${a} USDC</button>`).join('')}
        <a class="btn-secondary btn" href="${escapeHtml(payExample)}">Open 0.50 USDC pay link</a>
      </div>
      <h2>Sign in with WaaP</h2>
      <p>WaaP is the official human.tech wallet iframe (<code>initWaaP</code> / <code>initWaaPSquid</code>). It signs EVM (ENS) and Sui (USDC) after a human approval — this page never sees a key.</p>
      <div class="actions">
        <button type="button" id="btn-waap-connect">Sign in with WaaP</button>
        <button type="button" class="secondary" id="btn-waap-evm">Use WaaP for EVM / ENS</button>
      </div>
      <p class="status" id="waap-status"></p>
    </div>`;
  return page('Creator demo — Brave Shield Agents', body, head);
}

export function payRequestHtml(input: {
  origin: string;
  to: string;
  amount: string;
  memo?: string;
  network: 'mainnet' | 'testnet';
  from?: string;
  recipientAddress?: string;
  digest?: string;
  amountDisplay?: string;
  nameStatus?: string;
  error?: string;
}): string {
  const url = buildPayLink({ to: input.to, amount: input.amount, memo: input.memo, network: input.network, from: input.from }, input.origin);
  const qr = qrSvg(url, 5);
  const body = `
    <div class="card" data-waap-page="pay" data-pay-to="${escapeHtml(input.to)}" data-pay-amount="${escapeHtml(input.amount)}" data-pay-network="${input.network}" data-pay-memo="${escapeHtml(input.memo ?? '')}" data-pay-from="${escapeHtml(input.from ?? '')}">
      <span class="badge">Atlas Pay Link · $0.00 Gas Sponsored</span>
      <h1>Brave Shield Agents zero-fee USDC payment request</h1>
      ${input.error ? `<p class="err">${escapeHtml(input.error)}</p>` : ''}
      <div class="row"><span class="label">Recipient</span><span>${payRecipientHtml(input.to, input.recipientAddress, input.nameStatus)}</span></div>
      <div class="row"><span class="label">Amount</span><strong>${escapeHtml(input.amountDisplay ?? `${input.amount} USDC`)}</strong></div>
      <div class="row"><span class="label">Network fee</span><span>$0.00 (Gas Sponsored) · ${input.network}</span></div>
      <div class="row"><span class="label">Move call</span><span class="mono">0x2::balance::send_funds</span></div>
      <div class="row"><span class="label">Permission</span><span>Transfers exact USDC amount only — no token approvals or object drainage</span></div>
      ${input.memo ? `<div class="row"><span class="label">Memo</span><span>${escapeHtml(input.memo)}</span></div>` : ''}
      <div class="row"><span class="label">Intent digest</span><span class="mono" id="pay-digest">${input.digest ? escapeHtml(input.digest) : 'Computed when the payer is known (connect WaaP or open in the extension).'}</span></div>
      <div class="qr">${qr}</div>
      <div class="actions">
        <button type="button" class="secondary" id="btn-copy-link" data-link="${escapeHtml(url)}">Copy payment link</button>
        <button type="button" class="secondary" id="btn-copy-intent">Copy unsigned intent / digest</button>
        <a class="btn" id="btn-open-wallet" href="${escapeHtml(url)}">Open in Brave Sui Wallet</a>
        <button type="button" id="btn-waap-connect">Sign in with WaaP</button>
      </div>
      <p class="status" id="waap-status">Nothing is signed until you approve it in WaaP or the extension confirmation sheet.</p>
    </div>`;
  return page('Brave Shield Agents Pay Link', body);
}

export async function resolvePaymentRecipient(input: string, env: Env): Promise<string | undefined> {
  const t = input.trim();
  if (/^0x[0-9a-fA-F]+$/.test(t) || /^[0-9a-fA-F]{64}$/.test(t)) return t;
  try {
    if (t.startsWith('@') || t.includes('/')) {
      const mvr = await handleMvrResolve(t, 'mainnet', env);
      return mvr.mvr?.packageId || mvr.ens?.addresses?.['784'] || mvr.ens?.addresses?.['sui'];
    }
    const lookup = await handleEnsLookup(t, env);
    return lookup.suiAddress || lookup.address;
  } catch {
    return undefined;
  }
}

export async function handleCreatorDiscover(urlRaw: string, env: Env, selfOrigin?: string): Promise<{ ok: true; discovery: CreatorDiscovery; resolvedAddress?: string }> {
  const url = assertSafeHttpsUrl(urlRaw);
  if (url.pathname === '/demo/creator' && (!selfOrigin || url.origin === selfOrigin)) {
    const html = creatorDemoHtml(url.origin);
    const discovery = discoverCreatorFromHtml(html, { pageUrl: url.toString() });
    if (!discovery) throw new PublicPageError('No brave-usdc-recipient or x402 payment identity was found.', 404, 'NOT_FOUND');
    if (discovery.nameGuard?.status === 'rejected') {
      throw new PublicPageError(`Recipient name rejected: ${discovery.nameGuard.reason}.`, 400, 'NAME_REJECTED');
    }
    const resolvedAddress = discovery.recipientAddress
      ?? await resolvePaymentRecipient(discovery.recipientInput, env);
    return { ok: true, discovery: { ...discovery, recipientAddress: resolvedAddress ?? discovery.recipientAddress }, resolvedAddress };
  }
  let current = url;
  let res: Response | undefined;
  for (let hop = 0; hop < 3; hop++) {
    res = await fetch(current.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: { accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1' },
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location');
      if (!loc) throw new PublicPageError('Redirect was missing a Location header.', 400, 'UNSAFE_URL');
      current = assertSafeRedirect(loc, current);
      continue;
    }
    break;
  }
  if (!res) throw new PublicPageError('Fetch failed.', 502);
  if (!res.ok) throw new PublicPageError(`Upstream returned HTTP ${res.status}.`, 400, 'FETCH_FAILED');
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > MAX_HTML_BYTES) throw new PublicPageError('The page is too large to inspect.', 400);
  const html = new TextDecoder('utf-8').decode(buf);
  const discovery = discoverCreatorFromHtml(html, { headers: res.headers, pageUrl: current.toString() });
  if (!discovery) throw new PublicPageError('No brave-usdc-recipient or x402 payment identity was found.', 404, 'NOT_FOUND');
  if (discovery.nameGuard?.status === 'rejected') {
    throw new PublicPageError(`Recipient name rejected: ${discovery.nameGuard.reason}.`, 400, 'NAME_REJECTED');
  }
  const resolvedAddress = discovery.recipientAddress
    ?? await resolvePaymentRecipient(discovery.recipientInput, env);
  return { ok: true, discovery: { ...discovery, recipientAddress: resolvedAddress ?? discovery.recipientAddress }, resolvedAddress };
}

export function payOpenLinkHtml(origin: string): string {
  const example = buildPayLink({ to: DEMO_RECIPIENT, amount: '0.50', memo: 'Thanks for the essay', network: 'mainnet' }, origin);
  const body = `
    <div class="card" data-waap-page="pay-open">
      <span class="badge">Atlas Pay Link · $0.00 Gas Sponsored</span>
      <h1>Open a Brave Shield Agents pay link</h1>
      <p>This page opens a zero-fee Sui USDC payment request. Nothing is signed until you approve it in WaaP or the Brave Shield Agents extension.</p>
      <p>To request a payment, open a link that includes a recipient and an amount, such as <code>/pay?to=vitalik.eth&amp;amount=0.50</code>. You can also start from the creator demo and use a preset tip button.</p>
      <div class="actions">
        <a class="btn" href="${escapeHtml(example)}">Open a 0.50 USDC example</a>
        <a class="btn-secondary btn" href="${escapeHtml(new URL('/demo/creator', origin).toString())}">View creator demo</a>
      </div>
    </div>`;
  return page('Brave Shield Agents Pay Link', body, '<meta name="description" content="Open a zero-fee Sui USDC pay link. Add a recipient and amount, or start from the creator demo." />');
}

export async function handlePayPage(requestUrl: URL, env: Env): Promise<{ html: string; status: number }> {
  const to = (requestUrl.searchParams.get('to') ?? requestUrl.searchParams.get('recipient') ?? '').trim();
  const amount = (requestUrl.searchParams.get('amount') ?? '').trim();
  if (!to && !amount) {
    return { html: payOpenLinkHtml(requestUrl.origin), status: 200 };
  }
  try {
    const params = parsePayLinkInput({
      to: requestUrl.searchParams.get('to') ?? '',
      amount: requestUrl.searchParams.get('amount') ?? '',
      memo: requestUrl.searchParams.get('memo') ?? '',
      network: requestUrl.searchParams.get('network') ?? 'mainnet',
      from: requestUrl.searchParams.get('from') ?? '',
    });
    const resolved = await resolvePaymentRecipient(params.to, env);
    const units = parseUsdc(params.amount);
    const amountDisplay = formatUsdcAmount(units);
    const verified = verifyPayLink(params, {
      origin: requestUrl.origin,
      recipientAddress: resolved,
    });
    if (!verified.ok) {
      return {
        html: payRequestHtml({
          origin: requestUrl.origin,
          ...params,
          network: params.network ?? 'mainnet',
          recipientAddress: resolved,
          amountDisplay,
          error: verified.error,
        }),
        status: 400,
      };
    }
    return {
      html: payRequestHtml({
        origin: requestUrl.origin,
        ...params,
        network: params.network ?? 'mainnet',
        recipientAddress: resolved,
        digest: verified.digest,
        amountDisplay,
        nameStatus: verified.nameGuard?.status === 'punycode-warning'
          ? 'Punycode name — confirm the decoded unicode'
          : verified.nameGuard?.status === 'valid'
            ? 'Verified name'
            : 'Verified address',
      }),
      status: 200,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid payment link.';
    return {
      html: payRequestHtml({
        origin: requestUrl.origin,
        to: requestUrl.searchParams.get('to') ?? '',
        amount: requestUrl.searchParams.get('amount') ?? '',
        memo: requestUrl.searchParams.get('memo') ?? undefined,
        network: requestUrl.searchParams.get('network') === 'testnet' ? 'testnet' : 'mainnet',
        error: message,
      }),
      status: 400,
    };
  }
}

export async function handlePayLinkVerify(body: unknown, origin: string, env: Env): Promise<PayLinkVerification & { resolvedAddress?: string }> {
  if (!body || typeof body !== 'object') {
    throw new PublicPageError('Request body must be a JSON object.', 400, 'INVALID_ARGUMENT');
  }
  const params = parsePayLinkInput(body as Record<string, unknown>);
  const resolved = await resolvePaymentRecipient(params.to, env);
  const verified = verifyPayLink(params, { origin, recipientAddress: resolved, knownAddresses: (body as { knownAddresses?: string[] }).knownAddresses });
  if (!verified.ok) throw new PublicPageError(verified.error, 400, verified.code);
  return { ...verified, resolvedAddress: resolved };
}

export { UnsafeUrlError };
