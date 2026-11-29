import { describe, expect, it } from 'vitest';
import {
  decodeSignatureBytes,
  deriveUserEncryptionSeed,
  domainSeparatedSeed,
  IKA_SEED_BYTES,
  NonDeterministicWalletError,
  seedMessageBytes,
} from '../shared/ika-user-seed';
import { IKA_SEED_DOMAIN } from '../shared/config';

describe('Ika user-share seed', () => {
  it('derives a 32-byte domain-separated seed from a signature', () => {
    const sig = new Uint8Array(64).map((_, i) => i);
    const seed = domainSeparatedSeed(sig, IKA_SEED_DOMAIN);
    expect(seed).toHaveLength(IKA_SEED_BYTES);
    expect(domainSeparatedSeed(sig, 'other-domain')).not.toEqual(seed);
  });

  it('includes the address in the personal-message payload', () => {
    const message = new TextDecoder().decode(seedMessageBytes('0xABC'));
    expect(message).toContain('0xabc');
    expect(message).toContain('Brave Sui USDC');
  });

  it('requires two matching signatures before first DKG', async () => {
    const signature = btoa('same-signature-bytes-for-test_______');
    const seed = await deriveUserEncryptionSeed('0x1', async () => ({ signature }));
    expect(seed).toHaveLength(32);

    let calls = 0;
    await expect(
      deriveUserEncryptionSeed('0x1', async () => {
        calls += 1;
        return { signature: btoa(`sig-${calls}---------------------------`) };
      }),
    ).rejects.toBeInstanceOf(NonDeterministicWalletError);
  });

  it('decodes hex and base64 signatures', () => {
    expect(Array.from(decodeSignatureBytes('0a0b'))).toEqual([10, 11]);
    expect(Array.from(decodeSignatureBytes(btoa('A')))).toEqual([65]);
  });
});
