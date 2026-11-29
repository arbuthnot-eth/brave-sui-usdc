import { describe, expect, it } from 'vitest';
import {
  DOMAIN_MEMORY,
  DOMAIN_VAULT,
  IDENTITY_LENGTH,
  SEAL_SERVERS_MAINNET,
  SEAL_SERVERS_TESTNET,
  buildSealIdentity,
  parseSealIdentity,
} from '../shared/seal';

const VAULT = '0x' + 'ab'.repeat(32);

describe('Seal 40-byte identity', () => {
  it('encodes vault_id || domain || reserved || key_version_le || reserved', () => {
    const id = buildSealIdentity({ vaultId: VAULT, domain: DOMAIN_VAULT, keyVersion: 0x0201 });
    expect(id.bytes).toHaveLength(IDENTITY_LENGTH);
    expect(id.hex).toHaveLength(80);
    expect(id.bytes[32]).toBe(DOMAIN_VAULT);
    expect(id.bytes[33]).toBe(0);
    expect(id.bytes[34]).toBe(0x01);
    expect(id.bytes[35]).toBe(0x02);
    expect(id.vaultId).toBe(VAULT);
    const parsed = parseSealIdentity(id.hex);
    expect(parsed.domain).toBe(DOMAIN_VAULT);
    expect(parsed.keyVersion).toBe(0x0201);
    expect(parsed.vaultId).toBe(VAULT);
  });

  it('keeps vault file and agent memory domains isolated', () => {
    const vault = buildSealIdentity({ vaultId: VAULT, domain: DOMAIN_VAULT, keyVersion: 3 });
    const memory = buildSealIdentity({ vaultId: VAULT, domain: DOMAIN_MEMORY, keyVersion: 3 });
    expect(vault.hex.slice(0, 64)).toBe(memory.hex.slice(0, 64));
    expect(vault.bytes[32]).toBe(0);
    expect(memory.bytes[32]).toBe(1);
    expect(vault.hex).not.toBe(memory.hex);
    expect(parseSealIdentity(memory.bytes).domain).toBe(DOMAIN_MEMORY);
  });

  it('rejects the wrong length or an unknown domain byte', () => {
    expect(() => parseSealIdentity(new Uint8Array(16))).toThrow(/40 bytes/);
    const bad = buildSealIdentity({ vaultId: VAULT, domain: DOMAIN_VAULT }).bytes.slice();
    bad[32] = 9;
    expect(() => parseSealIdentity(bad)).toThrow(/domain/);
  });

  it('uses the same 2-of-3 passki / Thunder key-server IDs', () => {
    expect(SEAL_SERVERS_MAINNET).toHaveLength(3);
    expect(SEAL_SERVERS_TESTNET).toHaveLength(3);
    expect(SEAL_SERVERS_MAINNET[0].objectId.startsWith('0x145540d9')).toBe(true);
    expect(SEAL_SERVERS_MAINNET[1].objectId.startsWith('0xe0eb52eb')).toBe(true);
    expect(SEAL_SERVERS_MAINNET[2].objectId.startsWith('0x4a65b4ff')).toBe(true);
    expect(SEAL_SERVERS_TESTNET[0].objectId.startsWith('0x9c949e53')).toBe(true);
  });
});
