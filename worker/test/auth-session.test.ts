import { afterEach, describe, expect, it } from 'vitest';
import { p256 } from '@noble/curves/nist.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { preferBraveEthereum } from '../../src/shared/brave-wallet';
import { base58Encode } from '../../src/shared/ens';
import { bytesToBase64Url, bytesToHex } from '../../src/shared/encoding';
import { AUTH_SESSION_COOKIE, buildSiweMessage, sessionCookieValue } from '../../src/shared/standalone-auth';
import worker from '../src/index';
import { resetAuthStore } from '../src/auth-session';
import { encodeCbor, encodeCoseEs256, rpIdHash } from '../src/webauthn';

const env = {} as Env;
const ORIGIN = 'http://localhost:8787';

afterEach(() => {
  resetAuthStore();
});

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function u32be(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
}

function u16be(value: number): Uint8Array {
  const out = new Uint8Array(2);
  new DataView(out.buffer).setUint16(0, value);
  return out;
}

function evmAddressFromSecret(secret: Uint8Array): string {
  const pub = secp256k1.getPublicKey(secret, false);
  return `0x${bytesToHex(keccak_256(pub.slice(1)).slice(12))}`;
}

function cookieFrom(res: Response): string | null {
  return sessionCookieValue(res.headers.get('set-cookie'), AUTH_SESSION_COOKIE);
}

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return worker.fetch(new Request(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  }), env);
}

function get(path: string, headers: Record<string, string> = {}) {
  return worker.fetch(new Request(`${ORIGIN}${path}`, { headers }), env);
}

describe('standalone Atlas sign-in page', () => {
  it('serves /waap-bridge without extension state and without the old error copy', async () => {
    const res = await get('/waap-bridge');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Brave Shield Agents');
    expect(html).toContain('Create Passkey');
    expect(html).toContain('Connect Brave Wallet');
    expect(html).toContain('Connect Brave Solana');
    expect(html).toContain('Continue with WaaP');
    expect(html).toContain('Sign out');
    expect(html).toContain('id="signed-in"');
    expect(html).not.toContain('Open this page from the Sui USDC extension');
    expect(html).not.toContain('one-time login state');
  });

  it('prefers the Brave EIP-1193 provider when several are injected', () => {
    const brave = { isBraveWallet: true, request: async () => [] };
    const metamask: { isMetaMask: boolean; isBraveWallet: boolean; request: () => Promise<unknown>; providers: object[] } = {
      isMetaMask: true,
      isBraveWallet: false,
      request: async () => [],
      providers: [],
    };
    metamask.providers = [metamask, brave];
    expect(preferBraveEthereum({ ethereum: metamask })).toBe(brave);
    expect(preferBraveEthereum({})).toBeUndefined();
  });
});

describe('auth challenge and session cookies', () => {
  it('mints a one-time nonce without extension state', async () => {
    const res = await post('/api/auth/challenge', { purpose: 'session' });
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; challengeId: string; challenge: string; rpId: string; autoSign: boolean };
    expect(body.ok).toBe(true);
    expect(body.challengeId).toMatch(/^[0-9a-f]{64}$/);
    expect(body.rpId).toBe('localhost');
    expect(body.autoSign).toBe(false);
    expect(body.challenge).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('returns signedIn=false with no cookie, then sets and clears an HttpOnly session', async () => {
    const empty = await get('/api/auth/session');
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ ok: true, signedIn: false });

    const secret = secp256k1.utils.randomSecretKey();
    const address = evmAddressFromSecret(secret);
    const minted = await (await post('/api/auth/challenge', { purpose: 'siwe', address, chainId: 1 })).json() as { challengeId: string; message: string };
    const sig = secp256k1.sign(
      keccak_256(new TextEncoder().encode(`\x19Ethereum Signed Message:\n${minted.message.length}${minted.message}`)),
      secret,
      { prehash: false, format: 'recovered' },
    );
    // Convert recId||r||s to r||s||v (v=27/28)
    const rsV = new Uint8Array(65);
    rsV.set(sig.slice(1), 0);
    rsV[64] = 27 + sig[0]!;
    const verified = await post('/api/auth/siwe/verify', {
      challengeId: minted.challengeId,
      address,
      signature: `0x${bytesToHex(rsV)}`,
      message: minted.message,
    });
    expect(verified.status).toBe(200);
    const setCookie = verified.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain(`${AUTH_SESSION_COOKIE}=`);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Lax/i);
    expect(setCookie).not.toMatch(/Secure/i); // http://localhost
    const token = cookieFrom(verified);
    expect(token).toMatch(/^[0-9a-f]{64}$/i);
    const body = await verified.json() as { signedIn: boolean; address: string; method: string };
    expect(body.signedIn).toBe(true);
    expect(body.method).toBe('brave-wallet');
    expect(body.address).toBe(address.toLowerCase());

    const session = await get('/api/auth/session', { cookie: `${AUTH_SESSION_COOKIE}=${token}` });
    expect(await session.json()).toMatchObject({ ok: true, signedIn: true, address: address.toLowerCase() });

    const loggedOut = await post('/api/auth/logout', {}, { cookie: `${AUTH_SESSION_COOKIE}=${token}` });
    expect(loggedOut.status).toBe(200);
    expect(loggedOut.headers.get('set-cookie') ?? '').toMatch(/Max-Age=0/);
    const after = await get('/api/auth/session', { cookie: `${AUTH_SESSION_COOKIE}=${token}` });
    expect(await after.json()).toEqual({ ok: true, signedIn: false });
  });
});

describe('SIWE and Solana verification', () => {
  it('rejects a reused SIWE nonce', async () => {
    const secret = secp256k1.utils.randomSecretKey();
    const address = evmAddressFromSecret(secret);
    const minted = await (await post('/api/auth/challenge', { purpose: 'siwe', address })).json() as { challengeId: string; message: string };
    const recovered = secp256k1.sign(
      keccak_256(new TextEncoder().encode(`\x19Ethereum Signed Message:\n${minted.message.length}${minted.message}`)),
      secret,
      { prehash: false, format: 'recovered' },
    );
    const rsV = new Uint8Array(65);
    rsV.set(recovered.slice(1), 0);
    rsV[64] = 27 + recovered[0]!;
    const payload = { challengeId: minted.challengeId, address, signature: `0x${bytesToHex(rsV)}`, message: minted.message };
    expect((await post('/api/auth/siwe/verify', payload)).status).toBe(200);
    const replay = await post('/api/auth/siwe/verify', payload);
    expect(replay.status).toBe(409);
    const err = await replay.json() as { error: string };
    expect(err.error).toMatch(/already used/);
  });

  it('rejects a SIWE signature from a different key', async () => {
    const address = evmAddressFromSecret(secp256k1.utils.randomSecretKey());
    const minted = await (await post('/api/auth/challenge', { purpose: 'siwe', address })).json() as { challengeId: string; message: string };
    const other = secp256k1.utils.randomSecretKey();
    const recovered = secp256k1.sign(
      keccak_256(new TextEncoder().encode(`\x19Ethereum Signed Message:\n${minted.message.length}${minted.message}`)),
      other,
      { prehash: false, format: 'recovered' },
    );
    const rsV = new Uint8Array(65);
    rsV.set(recovered.slice(1), 0);
    rsV[64] = 27 + recovered[0]!;
    const res = await post('/api/auth/siwe/verify', {
      challengeId: minted.challengeId,
      address,
      signature: `0x${bytesToHex(rsV)}`,
      message: minted.message,
    });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toMatch(/does not match/);
  });

  it('verifies a Solana signMessage login and rejects reuse', async () => {
    const secret = ed25519.utils.randomSecretKey();
    const pub = ed25519.getPublicKey(secret);
    const address = base58Encode(pub);
    const minted = await (await post('/api/auth/challenge', { purpose: 'solana', address })).json() as { challengeId: string; message: string };
    expect(minted.message).toContain(address);
    const signature = ed25519.sign(new TextEncoder().encode(minted.message), secret);
    const payload = {
      challengeId: minted.challengeId,
      address,
      signature: bytesToBase64Url(signature),
      message: minted.message,
    };
    const ok = await post('/api/auth/solana/verify', payload);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, signedIn: true, method: 'brave-solana', address });
    const replay = await post('/api/auth/solana/verify', payload);
    expect(replay.status).toBe(409);
  });

  it('verifies a WaaP Sui personal-message login', async () => {
    const keypair = new Ed25519Keypair();
    const address = keypair.getPublicKey().toSuiAddress();
    const minted = await (await post('/api/auth/challenge', { purpose: 'waap', address })).json() as { challengeId: string; message: string };
    const signed = await keypair.signPersonalMessage(new TextEncoder().encode(minted.message));
    const res = await post('/api/auth/waap/verify', {
      kind: 'sui',
      challengeId: minted.challengeId,
      address,
      signature: signed.signature,
      message: minted.message,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, signedIn: true, method: 'waap', address });
  });

  it('builds a SIWE message that names the host and forbids transactions', () => {
    const message = buildSiweMessage({
      domain: 'atlas.imbibed.workers.dev',
      origin: 'https://atlas.imbibed.workers.dev',
      address: '0x0000000000000000000000000000000000000001',
      nonce: 'ab'.repeat(32),
      issuedAt: '2026-11-30T00:00:00.000Z',
      expirationTime: '2026-11-30T00:10:00.000Z',
    });
    expect(message).toContain('atlas.imbibed.workers.dev wants you to sign in');
    expect(message).toContain('never a transaction');
    expect(message).toContain('URI: https://atlas.imbibed.workers.dev/waap-bridge');
  });
});

describe('WebAuthn passkey register and assert', () => {
  function authData(opts: { rpId: string; flags: number; signCount: number; credId?: Uint8Array; publicKey?: Uint8Array }): Uint8Array {
    const head = concat(rpIdHash(opts.rpId), Uint8Array.of(opts.flags), u32be(opts.signCount));
    if (!opts.credId || !opts.publicKey) return head;
    return concat(head, new Uint8Array(16), u16be(opts.credId.length), opts.credId, encodeCoseEs256(opts.publicKey));
  }

  function clientData(type: 'webauthn.create' | 'webauthn.get', challenge: string, origin = ORIGIN): Uint8Array {
    return new TextEncoder().encode(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }

  it('registers a passkey, issues a session, signs in again, and rejects a reused nonce', async () => {
    const secret = p256.utils.randomSecretKey();
    const pub = p256.getPublicKey(secret, false);
    const credId = new Uint8Array(16).map((_, i) => i + 1);

    const options = await (await post('/api/auth/passkey/options', { mode: 'create' })).json() as {
      challengeId: string;
      publicKey: { challenge: string; rp: { id: string } };
    };
    const attestationAuth = authData({ rpId: 'localhost', flags: 0x45, signCount: 0, credId, publicKey: pub });
    const attestationObject = encodeCbor(new Map<unknown, unknown>([
      ['fmt', 'none'],
      ['attStmt', {}],
      ['authData', attestationAuth],
    ]));
    const createPayload = {
      challengeId: options.challengeId,
      id: bytesToBase64Url(credId),
      rawId: bytesToBase64Url(credId),
      type: 'public-key',
      response: {
        clientDataJSON: bytesToBase64Url(clientData('webauthn.create', options.publicKey.challenge)),
        attestationObject: bytesToBase64Url(attestationObject),
      },
    };
    const created = await post('/api/auth/passkey/verify', createPayload);
    expect(created.status).toBe(200);
    const createdBody = await created.json() as { signedIn: boolean; method: string; credentialId: string };
    expect(createdBody.signedIn).toBe(true);
    expect(createdBody.method).toBe('passkey');
    expect(createdBody.credentialId).toBe(bytesToBase64Url(credId));
    expect(cookieFrom(created)).toBeTruthy();

    const replayCreate = await post('/api/auth/passkey/verify', createPayload);
    expect(replayCreate.status).toBe(409);

    const assertOpts = await (await post('/api/auth/passkey/options', { mode: 'assert' })).json() as {
      challengeId: string;
      publicKey: { challenge: string };
    };
    const getAuth = authData({ rpId: 'localhost', flags: 0x05, signCount: 2 });
    const client = clientData('webauthn.get', assertOpts.publicKey.challenge);
    const signed = concat(getAuth, sha256(client));
    const signature = p256.sign(sha256(signed), secret, { prehash: false });
    const asserted = await post('/api/auth/passkey/verify', {
      challengeId: assertOpts.challengeId,
      id: bytesToBase64Url(credId),
      rawId: bytesToBase64Url(credId),
      type: 'public-key',
      response: {
        clientDataJSON: bytesToBase64Url(client),
        authenticatorData: bytesToBase64Url(getAuth),
        signature: bytesToBase64Url(signature),
      },
    });
    expect(asserted.status).toBe(200);
    expect(await asserted.json()).toMatchObject({ signedIn: true, method: 'passkey' });

    const replayAssert = await post('/api/auth/passkey/verify', {
      challengeId: assertOpts.challengeId,
      id: bytesToBase64Url(credId),
      rawId: bytesToBase64Url(credId),
      type: 'public-key',
      response: {
        clientDataJSON: bytesToBase64Url(client),
        authenticatorData: bytesToBase64Url(getAuth),
        signature: bytesToBase64Url(signature),
      },
    });
    expect(replayAssert.status).toBe(409);
  });
});
