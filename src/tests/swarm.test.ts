import { describe, expect, it } from 'vitest';
import { READ_MEMORY, SPEND_USDC, WRITE_STORAGE, type AgentPolicy } from '../shared/strawman';
import {
  assertCanPinWalrus,
  assertSwarmTaskAllowed,
  pickAgentForTask,
  summarizeSwarm,
} from '../shared/swarm';

function policy(overrides: Partial<AgentPolicy> = {}): AgentPolicy {
  return {
    agentCapId: '0xcap',
    vaultId: '0xvault',
    agentAddress: '0x' + '11'.repeat(32),
    scopes: READ_MEMORY,
    expiresMs: Date.now() + 60_000,
    revoked: false,
    ...overrides,
  };
}

describe('Swarm coordinator helpers', () => {
  it('enforces AgentCap scopes for lookup, quotes, and Walrus pins', () => {
    const reader = policy({ scopes: READ_MEMORY });
    expect(() => assertSwarmTaskAllowed(reader, 'address_lookup')).not.toThrow();
    expect(() => assertSwarmTaskAllowed(reader, 'tank_quote')).not.toThrow();
    expect(() => assertCanPinWalrus(reader)).toThrow(/WRITE_STORAGE/);
    expect(() => assertSwarmTaskAllowed(policy({ scopes: SPEND_USDC }), 'address_lookup')).toThrow(/not allowed to run address_lookup/);
  });

  it('picks the next in-scope agent and summarizes successes', () => {
    const agents = [
      policy({ agentCapId: '0xspend', scopes: SPEND_USDC }),
      policy({ agentCapId: '0xread', scopes: READ_MEMORY | WRITE_STORAGE }),
    ];
    const picked = pickAgentForTask(agents, 'address_lookup', 0);
    expect(picked?.agent.agentCapId).toBe('0xread');
    const summary = summarizeSwarm([
      { type: 'address_lookup', agent: { agentCapId: '0xread', agentAddress: agents[1].agentAddress }, ok: true },
      { type: 'tank_quote', agent: { agentCapId: '0xread', agentAddress: agents[1].agentAddress }, ok: false, error: 'quota' },
    ], 1, 2);
    expect(summary.ok).toBe(false);
    expect(summary.succeeded).toBe(1);
    expect(summary.failed).toBe(1);
  });
});
