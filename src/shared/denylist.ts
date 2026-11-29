import { getDenyListUrl } from './config';
import { emptyDenyList, normalizeSuiAddress, parseDenyListPayload, type DenyList } from './usdc';

const CACHE_TTL_MS = 10 * 60 * 1000;
let cached: { list: DenyList; at: number } | null = null;

export async function loadDenyList(fetchImpl: typeof fetch = fetch): Promise<DenyList> {
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.list;
  const url = getDenyListUrl();
  if (!url) {
    cached = { list: emptyDenyList(), at: Date.now() };
    return cached.list;
  }
  const res = await fetchImpl(url, { method: 'GET' });
  if (!res.ok) {
    throw new Error(`Could not load the Circle deny list (${res.status}). Try again.`);
  }
  const payload = await res.json();
  const addresses = new Set<string>();
  for (const item of parseDenyListPayload(payload)) {
    try {
      addresses.add(normalizeSuiAddress(item));
    } catch {
      /* skip malformed entries */
    }
  }
  const list: DenyList = { addresses, source: 'remote' };
  cached = { list, at: Date.now() };
  return list;
}

export function clearDenyListCache(): void {
  cached = null;
}
