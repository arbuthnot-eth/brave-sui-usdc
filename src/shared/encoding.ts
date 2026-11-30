/** Safe base64 helpers for Uint8Array (chunked to avoid stack limits on large PTBs). */

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function base64ToBytes(value: string): Uint8Array {
  const trimmed = value.trim();
  if (!trimmed) throw new Error('Expected a base64 string.');
  const bin = atob(trimmed);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
