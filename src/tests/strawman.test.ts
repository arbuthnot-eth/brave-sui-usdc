import { describe, expect, it } from 'vitest';
import {
  APPEND_MEMORY,
  AgentPolicyError,
  READ_MEMORY,
  READ_VAULT,
  SPEND_USDC,
  WRITE_STORAGE,
  assertAgentAllowed,
  describeScopes,
  generateStrawmanKeypair,
  hasScope,
  scopesFromFlags,
  strawmanFromSecretKey,
  type AgentPolicy,
} from '../shared/strawman';

const policy: AgentPolicy = {
  agentCapId: '0xcap',
  vaultId: '0xvault',
  agentAddress: '0x' + '11'.repeat(32),
  scopes: READ_MEMORY | APPEND_MEMORY,
  expiresMs: Date.now() + 60_000,
  revoked: false,
};

describe('strawman keys and scope policy', () => {
  it('generates a disposable Ed25519 key that round-trips from its secret', () => {
    const made = generateStrawmanKeypair();
    expect(made.address.startsWith('0x')).toBe(true);
    expect(made.address).toHaveLength(66);
    const restored = strawmanFromSecretKey(made.secretKey);
    expect(restored.getPublicKey().toSuiAddress()).toBe(made.address);
  });

  it('encodes and describes the AgentCap scope bitmask', () => {
    const scopes = scopesFromFlags({ READ_VAULT: true, SPEND_USDC: true, APPEND_MEMORY: false });
    expect(hasScope(scopes, READ_VAULT)).toBe(true);
    expect(hasScope(scopes, SPEND_USDC)).toBe(true);
    expect(hasScope(scopes, WRITE_STORAGE)).toBe(false);
    expect(describeScopes(scopes)).toEqual(['READ_VAULT', 'SPEND_USDC']);
  });

  it('allows an in-scope, unexpired, live agent and rejects the rest', () => {
    assertAgentAllowed(policy, { task: 'append_note' });
    assertAgentAllowed(policy, { task: 'read_memory' });
    assertAgentAllowed(policy, { task: 'summarize', sourceDomain: 'memory' });

    expect(() => assertAgentAllowed({ ...policy, revoked: true }, { task: 'append_note' }))
      .toThrow(AgentPolicyError);
    expect(() => assertAgentAllowed({ ...policy, expiresMs: Date.now() - 1 }, { task: 'append_note' }))
      .toThrow(/expired/);
    expect(() => assertAgentAllowed(policy, { task: 'summarize', sourceDomain: 'vault' }))
      .toThrow(/cannot read vault/);
    expect(() =>
      assertAgentAllowed({ ...policy, scopes: READ_VAULT }, { task: 'append_note' }),
    ).toThrow(/not allowed/);
    expect(() =>
      assertAgentAllowed(policy, { task: 'read_memory', vaultId: '0xother' }),
    ).toThrow(/does not belong/);
  });
});
