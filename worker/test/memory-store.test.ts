import { afterEach, describe, expect, it } from 'vitest';
import {
  createFakeWalrusClient,
} from '../src/walrus-client';
import {
  MEMORY_ENVELOPE_MAGIC,
  createInMemoryMemoryStore,
  createWalrusMemoryStore,
  decryptMemoryEnvelope,
  encryptMemoryEnvelope,
  isMemoryEnvelope,
  redactSecrets,
  resetMemoryStore,
  scoreMemory,
} from '../src/memory-store';

describe('Shield memory store', () => {
  afterEach(() => {
    resetMemoryStore();
  });

  it('remembers, recalls, and forgets in the in-memory fake', async () => {
    const store = createInMemoryMemoryStore();
    const flagged = await store.remember({
      owner: '0xvault',
      kind: 'flagged_address',
      subject: '0x' + 'ab'.repeat(20),
      text: 'Flagged lookalike USDC recipient after a poisoning attempt.',
      tags: ['poisoning', 'usdc'],
    });
    await store.remember({
      owner: '0xvault',
      kind: 'homoglyph_ens',
      subject: 'аlice.eth',
      text: 'Cyrillic аlice.eth collided with alice.eth.',
      tags: ['homoglyph'],
    });
    const hits = await store.recall({ owner: '0xvault', query: 'poisoning' });
    expect(hits[0]?.id).toBe(flagged.id);
    expect(hits[0]?.score).toBeGreaterThan(0);

    const forgotten = await store.forget({ owner: '0xvault', id: flagged.id });
    expect(forgotten.ids).toEqual([flagged.id]);
    const after = await store.recall({ owner: '0xvault', query: 'poisoning' });
    expect(after).toHaveLength(0);
    expect(await store.list('0xvault')).toHaveLength(1);
  });

  it('redacts credentials but keeps addresses', () => {
    const address = '0x' + 'ab'.repeat(32);
    const result = redactSecrets(`Allow ${address} but never keep suiprivkey1abcdefghijklmnopqrstuvwxyz or Bearer sk-live-abcdefghijklmnopqrstuvwxyz`);
    expect(result.text).toContain(address);
    expect(result.text).not.toMatch(/suiprivkey1/);
    expect(result.text).not.toMatch(/Bearer sk-live/);
    expect(result.redacted).toEqual(expect.arrayContaining(['suiprivkey', 'api_key']));
  });

  it('encrypts Walrus payloads and refuses plaintext publishes without a key', async () => {
    const walrus = createFakeWalrusClient();
    const locked = createWalrusMemoryStore({ env: {}, walrus });
    await expect(locked.remember({ owner: '0xvault', text: 'secret allowlist' }))
      .rejects.toMatchObject({ status: 503 });

    const store = createWalrusMemoryStore({
      env: { MEMORY_ENCRYPTION_KEY: 'unit-test-memory-key' },
      walrus,
    });
    const remembered = await store.remember({
      owner: '0xvault',
      kind: 'allowlist',
      subject: 'alice.eth',
      text: 'User allow-listed alice.eth after a manual review.',
    });
    expect(remembered.blobId).toBeTruthy();
    const raw = await walrus.getBlob(remembered.blobId!);
    expect(isMemoryEnvelope(raw)).toBe(true);
    expect(new TextDecoder().decode(raw.slice(0, 4))).toBe(MEMORY_ENVELOPE_MAGIC);
    const plain = await decryptMemoryEnvelope(raw, 'unit-test-memory-key');
    expect(JSON.parse(new TextDecoder().decode(plain)).text).toContain('allow-listed');
    expect(new TextDecoder().decode(raw)).not.toContain('allow-listed');

    const hits = await store.recall({ owner: '0xvault', subject: 'alice.eth' });
    expect(hits).toHaveLength(1);
    await store.forget({ owner: '0xvault', subject: 'alice.eth' });
    expect(await store.recall({ owner: '0xvault', query: 'alice' })).toHaveLength(0);
    // Blob remains readable after forget, matching MemWal's index-only delete.
    expect(isMemoryEnvelope(await walrus.getBlob(remembered.blobId!))).toBe(true);
  });

  it('round-trips the SHM1 envelope and scores kind/subject filters', async () => {
    const message = new TextEncoder().encode('{"hello":"shield"}');
    const envelope = await encryptMemoryEnvelope(message, 'k');
    expect(await decryptMemoryEnvelope(envelope, 'k')).toEqual(message);
    await expect(decryptMemoryEnvelope(envelope, 'wrong')).rejects.toBeTruthy();

    const row = {
      id: '1',
      owner: '0x1',
      namespace: 'shield',
      kind: 'poisoning_attempt' as const,
      text: 'Offset lookalike 0xabc… submitted for a transfer.',
      tags: ['poisoning'],
      subject: '0xabc',
      createdAt: 1,
      contentHash: 'h',
    };
    expect(scoreMemory(row, { owner: '0x1', query: 'lookalike' })).toBeGreaterThan(0);
    expect(scoreMemory(row, { owner: '0x1', kind: 'allowlist' })).toBe(0);
  });
});
