/**
 * Coordinator types for strawman agent swarms that fan out read/value
 * tasks, verify Nautilus TEE envelopes, and pin an aggregated report
 * to Walrus.
 */
import { AgentPolicyError, hasScope, READ_MEMORY, READ_VAULT, WRITE_STORAGE, type AgentPolicy } from './strawman';
import type { EnsLookupResult } from './ens-lookup';
import type { NautilusAttestedEnvelope } from './nautilus';
import type { TankTopUpQuote } from './gas-tank';

export const SWARM_TASK_TYPES = ['address_lookup', 'tank_quote', 'walrus_snapshot_verify'] as const;
export type SwarmTaskType = (typeof SWARM_TASK_TYPES)[number];

export interface SwarmTask {
  type: SwarmTaskType;
  address?: string;
  coinType?: number | string;
  usdcUnits?: string;
  walrusBlobId?: string;
  envelope?: NautilusAttestedEnvelope;
  ownerSuiAddress?: string;
}

export interface SwarmAgentAssignment {
  agentCapId: string;
  agentAddress: string;
  label?: string;
}

export interface SwarmTaskResult {
  type: SwarmTaskType;
  agent: SwarmAgentAssignment;
  ok: boolean;
  error?: string;
  lookup?: EnsLookupResult;
  quote?: TankTopUpQuote;
  verified?: boolean;
  nautilusOk?: boolean;
  walrusBlobId?: string;
}

export interface SwarmResult {
  ok: boolean;
  startedAt: number;
  finishedAt: number;
  results: SwarmTaskResult[];
  walrusBlobId?: string;
  attested?: boolean;
  attestation?: NautilusAttestedEnvelope;
  failed: number;
  succeeded: number;
}

export const SWARM_QUOTA_USDC_UNITS = 1_000n;

export function isSwarmTaskType(value: unknown): value is SwarmTaskType {
  return value === 'address_lookup' || value === 'tank_quote' || value === 'walrus_snapshot_verify';
}

export function requiredScopesForSwarmTask(type: SwarmTaskType): number[] {
  if (type === 'address_lookup' || type === 'tank_quote') return [READ_MEMORY];
  return [READ_VAULT, READ_MEMORY];
}

export function assertSwarmTaskAllowed(policy: AgentPolicy, type: SwarmTaskType, now = Date.now()): void {
  if (policy.revoked) throw new AgentPolicyError('revoked', 'This strawman agent has been revoked.');
  if (now >= policy.expiresMs) throw new AgentPolicyError('expired', 'This strawman agent has expired.');
  const needed = requiredScopesForSwarmTask(type);
  const allowed = needed.some((bit) => hasScope(policy.scopes, bit));
  if (!allowed) {
    throw new AgentPolicyError('scope', `This agent is not allowed to run ${type}.`);
  }
}

export function assertCanPinWalrus(policy: AgentPolicy, now = Date.now()): void {
  if (policy.revoked) throw new AgentPolicyError('revoked', 'This strawman agent has been revoked.');
  if (now >= policy.expiresMs) throw new AgentPolicyError('expired', 'This strawman agent has expired.');
  if (!hasScope(policy.scopes, WRITE_STORAGE)) {
    throw new AgentPolicyError('scope', 'Pinning a swarm report to Walrus requires WRITE_STORAGE.');
  }
}

export function pickAgentForTask(agents: AgentPolicy[], type: SwarmTaskType, cursor: number, now = Date.now()): { agent: AgentPolicy; next: number } | undefined {
  if (agents.length === 0) return undefined;
  for (let i = 0; i < agents.length; i++) {
    const index = (cursor + i) % agents.length;
    const agent = agents[index];
    try {
      assertSwarmTaskAllowed(agent, type, now);
      return { agent, next: index + 1 };
    } catch {
      /* try the next agent */
    }
  }
  return undefined;
}

export function summarizeSwarm(results: SwarmTaskResult[], startedAt: number, finishedAt = Date.now()): Omit<SwarmResult, 'walrusBlobId' | 'attestation' | 'attested'> {
  const succeeded = results.filter((row) => row.ok).length;
  return {
    ok: succeeded === results.length && results.length > 0,
    startedAt,
    finishedAt,
    results,
    failed: results.length - succeeded,
    succeeded,
  };
}
