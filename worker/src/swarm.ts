/**
 * Strawman agent swarm fan-out: scoped read/value tasks, Nautilus
 * envelope verification, optional Walrus pin of the aggregated report.
 */
import {
  assertCanPinWalrus,
  assertSwarmTaskAllowed,
  isSwarmTaskType,
  pickAgentForTask,
  summarizeSwarm,
  SWARM_QUOTA_USDC_UNITS,
  type SwarmResult,
  type SwarmTask,
  type SwarmTaskResult,
} from '../../src/shared/swarm';
import {
  NAUTILUS_INTENT_SCOPE,
  NautilusVerificationError,
  parseEnclaveSecretKey,
  signNautilusEnvelope,
  verifyNautilusEnvelope,
} from '../../src/shared/nautilus';
import { AgentPolicyError, type AgentPolicy } from '../../src/shared/strawman';
import { quoteUsdcTopUpWithVenues } from '../../src/shared/gas-tank';
import { getAgentPolicy } from './agent';
import { chargeTankMonthlyQuota, TankHttpError } from './gas-tank';
import { handleEnsLookup, pinLookupSnapshot, type LookupEnv } from './lookup';
import { proxyPublish, type WalrusNetwork } from './walrus-proxy';

export interface SwarmFanoutBody {
  owner?: string;
  agentCapIds?: string[];
  tasks?: SwarmTask[];
  pinWalrus?: boolean;
  network?: WalrusNetwork;
  now?: number;
}

export class SwarmHttpError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'SwarmHttpError';
    this.status = status;
  }
}

export async function handleSwarmFanout(body: SwarmFanoutBody, env?: LookupEnv, fetchImpl: typeof fetch = fetch): Promise<SwarmResult> {
  const tasks = body.tasks ?? [];
  if (tasks.length === 0) throw new SwarmHttpError('Provide at least one swarm task.', 400);
  for (const task of tasks) {
    if (!isSwarmTaskType(task.type)) throw new SwarmHttpError(`Unsupported swarm task: ${String((task as { type?: string }).type)}.`, 400);
  }
  const ids = body.agentCapIds ?? [];
  if (ids.length === 0) throw new SwarmHttpError('Provide at least one strawman agentCapId.', 400);

  const policies: AgentPolicy[] = [];
  for (const id of ids) {
    const policy = await getAgentPolicy(id, env);
    if (!policy) throw new SwarmHttpError(`Unknown strawman agent: ${id}.`, 404);
    policies.push(policy);
  }

  const startedAt = body.now ?? Date.now();
  let cursor = 0;
  const assignments = tasks.map((task) => {
    const picked = pickAgentForTask(policies, task.type, cursor, startedAt);
    if (picked) cursor = picked.next;
    return { task, policy: picked?.agent };
  });

  const results: SwarmTaskResult[] = await Promise.all(assignments.map(async ({ task, policy }) => {
    if (!policy) {
      return {
        type: task.type,
        agent: { agentCapId: ids[0], agentAddress: policies[0]?.agentAddress ?? '' },
        ok: false,
        error: 'No scoped strawman agent is allowed to run this task.',
      };
    }
    try {
      assertSwarmTaskAllowed(policy, task.type, startedAt);
      await chargeTankMonthlyQuota({
        sender: policy.agentAddress,
        owner: body.owner,
        agentCapId: policy.agentCapId,
        usdcCostUnits: SWARM_QUOTA_USDC_UNITS,
      }, env, startedAt);
      return await runSwarmTask(task, policy, env, fetchImpl, body.network ?? 'testnet', startedAt);
    } catch (error) {
      return {
        type: task.type,
        agent: { agentCapId: policy.agentCapId, agentAddress: policy.agentAddress },
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }));
  const summary = summarizeSwarm(results, startedAt, body.now ?? Date.now());
  let walrusBlobId: string | undefined;
  let attestation = undefined;
  if (body.pinWalrus) {
    const pinAgent = policies.find((policy) => {
      try {
        assertCanPinWalrus(policy, startedAt);
        return true;
      } catch {
        return false;
      }
    });
    if (!pinAgent) throw new SwarmHttpError('Pinning a swarm report to Walrus requires an agent with WRITE_STORAGE.', 403);
    const report = { ...summary, kind: 'brave-sui-usdc-swarm-report', version: 1 };
    const secret = env?.NAUTILUS_ENCLAVE_SECRET_KEY?.trim();
    if (secret) {
      attestation = signNautilusEnvelope(report, parseEnclaveSecretKey(secret), {
        intentScope: NAUTILUS_INTENT_SCOPE.SwarmReport,
        timestampMs: startedAt,
        pcr0Hex: env?.NAUTILUS_PCR0,
      });
    }
    const published = await proxyPublish(
      new TextEncoder().encode(JSON.stringify({ report, attestation: attestation ?? null })),
      { network: body.network ?? 'testnet', epochs: '1' },
      env ?? ({} as Env),
    );
    const payload = published.payload as { ok?: boolean; blobId?: string; error?: string };
    if (published.status >= 400 || !payload.blobId) {
      throw new SwarmHttpError(payload.error ?? 'Could not pin the swarm report to Walrus.', published.status >= 400 ? published.status : 502);
    }
    walrusBlobId = payload.blobId;
    if (attestation) attestation.walrusBlobId = walrusBlobId;
  }
  return {
    ...summary,
    walrusBlobId,
    attested: Boolean(attestation),
    attestation,
  };
}

async function runSwarmTask(
  task: SwarmTask,
  policy: AgentPolicy,
  env: LookupEnv | undefined,
  fetchImpl: typeof fetch,
  network: WalrusNetwork,
  now: number,
): Promise<SwarmTaskResult> {
  const agent = { agentCapId: policy.agentCapId, agentAddress: policy.agentAddress };
  if (task.type === 'address_lookup') {
    if (!task.address) throw new SwarmHttpError('address_lookup requires an address.', 400);
    const lookup = await handleEnsLookup(task.address, env, fetchImpl, {
      coinType: task.coinType,
      walrus: false,
      network,
      now,
    });
    return { type: task.type, agent, ok: true, lookup, walrusBlobId: lookup.walrusBlobId, nautilusOk: lookup.attested };
  }
  if (task.type === 'tank_quote') {
    const quote = await quoteUsdcTopUpWithVenues(
      BigInt(task.usdcUnits ?? '1000000'),
      { suiBps: 3000, ikaBps: 7000 },
    );
    return { type: task.type, agent, ok: true, quote };
  }
  const blobId = task.walrusBlobId;
  if (!blobId && !task.envelope) throw new SwarmHttpError('walrus_snapshot_verify requires a walrusBlobId or envelope.', 400);
  if (task.envelope) {
    verifyNautilusEnvelope(task.envelope, { now });
    return { type: task.type, agent, ok: true, verified: true, nautilusOk: true, walrusBlobId: blobId ?? task.envelope.walrusBlobId };
  }
  return { type: task.type, agent, ok: true, verified: Boolean(blobId), walrusBlobId: blobId };
}

export function swarmErrorStatus(error: unknown): number {
  if (error instanceof SwarmHttpError) return error.status;
  if (error instanceof TankHttpError) return error.status;
  if (error instanceof NautilusVerificationError) return 400;
  if (error instanceof AgentPolicyError) return 403;
  return 400;
}

export { pinLookupSnapshot };
