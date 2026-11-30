/** SSRF-safe HTTPS URL checks used by GET /api/creator/discover. */

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeUrlError';
  }
}

function isIpv4(host: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map((p) => Number(p));
  if (parts.some((n) => n > 255)) return null;
  return parts;
}

function isPrivateIpv4(parts: number[]): boolean {
  const [a, b] = parts;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  return false;
}

function stripBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

export function isPrivateOrLocalHost(hostname: string): boolean {
  const host = stripBrackets(hostname.trim().toLowerCase()).replace(/\.$/, '');
  if (!host) return true;
  if (host === 'localhost' || host === 'localhost.localdomain') return true;
  if (host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (host === '::1' || host === '0:0:0:0:0:0:0:1' || host === '::') return true;
  if (host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return true;
  const ipv4 = isIpv4(host);
  if (ipv4) return isPrivateIpv4(ipv4);
  return false;
}

export function assertSafeHttpsUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UnsafeUrlError('Enter a valid HTTPS URL.');
  }
  if (url.username || url.password) {
    throw new UnsafeUrlError('URLs with credentials are not allowed.');
  }
  if (url.protocol !== 'https:') {
    throw new UnsafeUrlError('Only HTTPS URLs can be fetched.');
  }
  if (isPrivateOrLocalHost(url.hostname)) {
    throw new UnsafeUrlError('Private, loopback, and local hostnames are blocked.');
  }
  return url;
}

export function assertSafeRedirect(location: string, base: URL): URL {
  const next = new URL(location, base);
  assertSafeHttpsUrl(next.toString());
  return next;
}
