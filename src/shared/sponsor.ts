/**
 * Optional sponsored-transaction fallback (Cloudflare Worker or similar).
 * Used only when protocol-level gasless is unavailable (testnet / congestion).
 *
 * The extension never holds a sponsor private key. The worker owns gas and
 * co-signs after allowlisting the PTB (USDC transfer / split / merge only).
 */
import type { SuiNetwork } from './config';

export interface SponsorRequest {
  transactionBlockB64: string;
  sender: string;
  network: SuiNetwork;
}

export interface SponsorResponse {
  signature?: string;
  digest?: string;
  transactionBlockB64?: string;
}

export async function requestSponsor(
  url: string,
  body: SponsorRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<SponsorResponse> {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Sponsor request failed (${res.status}): ${text || res.statusText}`);
  }
  const json = (await res.json()) as SponsorResponse;
  if (!json.signature && !json.digest) {
    throw new Error('Sponsor response was missing a signature or digest.');
  }
  return json;
}
