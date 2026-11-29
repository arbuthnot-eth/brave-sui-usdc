/**
 * Origin + one-time nonce validation for the HTTPS WaaP bridge.
 *
 * The extension opens the bridge with ?extId=&state=&action= and later
 * accepts chrome.runtime messages only from these origins, and only when
 * the one-time state parameter matches. Random sites cannot spoof login.
 */

export const DEFAULT_BRIDGE_ORIGIN_PATTERNS = [
  /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/i,
  /^https:\/\/[a-z0-9.-]+\.workers\.dev$/i,
  /^http:\/\/localhost:8787$/i,
  /^http:\/\/127\.0\.0\.1:8787$/i,
] as const;

export const STATE_TTL_MS = 10 * 60 * 1000;

export interface StoredBridgeState {
  state: string;
  createdAt: number;
  consumed?: boolean;
}

export class BridgeAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BridgeAuthError';
  }
}

export function normalizeOrigin(value: string): string {
  try {
    return new URL(value).origin;
  } catch {
    throw new BridgeAuthError('Invalid origin.');
  }
}

export function isAllowedBridgeOrigin(
  originOrUrl: string,
  extraOrigins: string[] = [],
  patterns: readonly RegExp[] = DEFAULT_BRIDGE_ORIGIN_PATTERNS,
): boolean {
  let origin: string;
  try {
    origin = new URL(originOrUrl).origin;
  } catch {
    return false;
  }
  if (extraOrigins.some((allowed) => {
    try { return new URL(allowed).origin === origin; } catch { return allowed === origin; }
  })) {
    return true;
  }
  return patterns.some((re) => re.test(origin));
}

export function isValidExtensionId(extId: string): boolean {
  return /^[a-p]{32}$/.test(extId.trim());
}

export function generateBridgeState(randomBytes: (n: number) => Uint8Array = defaultRandom): string {
  const bytes = randomBytes(32);
  let hex = '';
  for (const b of bytes) hex += b.toString(16).padStart(2, '0');
  return hex;
}

function defaultRandom(n: number): Uint8Array {
  const bytes = new Uint8Array(n);
  crypto.getRandomValues(bytes);
  return bytes;
}

export function isValidBridgeStateFormat(state: string): boolean {
  return /^[0-9a-f]{64}$/i.test(state.trim());
}

export function assertFreshBridgeState(
  presented: string,
  stored: StoredBridgeState | null | undefined,
  now = Date.now(),
  ttlMs = STATE_TTL_MS,
): void {
  if (!isValidBridgeStateFormat(presented)) {
    throw new BridgeAuthError('Bridge state is malformed.');
  }
  if (!stored?.state) {
    throw new BridgeAuthError('No pending WaaP login. Start sign-in from the extension.');
  }
  if (stored.consumed) {
    throw new BridgeAuthError('This WaaP login link was already used.');
  }
  if (stored.state.toLowerCase() !== presented.trim().toLowerCase()) {
    throw new BridgeAuthError('Bridge state does not match the pending login.');
  }
  if (now - stored.createdAt > ttlMs) {
    throw new BridgeAuthError('This WaaP login link has expired. Try again from the extension.');
  }
}

export function consumeBridgeState(stored: StoredBridgeState): StoredBridgeState {
  return { ...stored, consumed: true };
}
