/**
 * Disposable Ed25519 "strawman" keys and on-chain AgentCap scope policy.
 * The agent never holds the user's WaaP / Ika root key.
 */
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { decodeSuiPrivateKey, encodeSuiPrivateKey } from '@mysten/sui/cryptography';

export const READ_VAULT = 1;
export const WRITE_STORAGE = 2;
export const APPEND_MEMORY = 4;
export const READ_MEMORY = 8;
export const SPEND_USDC = 16;

export const SCOPE_BITS = {
  READ_VAULT,
  WRITE_STORAGE,
  APPEND_MEMORY,
  READ_MEMORY,
  SPEND_USDC,
} as const;

export type ScopeName = keyof typeof SCOPE_BITS;

export const SCOPE_LABELS: Record<ScopeName, string> = {
  READ_VAULT: 'Read vault files',
  WRITE_STORAGE: 'Write files',
  APPEND_MEMORY: 'Append memory',
  READ_MEMORY: 'Read memory',
  SPEND_USDC: 'Spend USDC',
};

export class AgentPolicyError extends Error {
  readonly code: 'revoked' | 'expired' | 'scope' | 'agent' | 'vault';
  constructor(code: AgentPolicyError['code'], message: string) {
    super(message);
    this.name = 'AgentPolicyError';
    this.code = code;
  }
}

export interface StrawmanKeypair {
  address: string;
  secretKey: string;
  publicKey: string;
}

export function generateStrawmanKeypair(): StrawmanKeypair {
  const keypair = Ed25519Keypair.generate();
  const secret = keypair.getSecretKey();
  const secretKey = typeof secret === 'string' ? secret : encodeSuiPrivateKey(secret, 'ED25519');
  return {
    address: keypair.getPublicKey().toSuiAddress(),
    secretKey,
    publicKey: keypair.getPublicKey().toBase64(),
  };
}

export function strawmanFromSecretKey(secretKey: string): Ed25519Keypair {
  if (secretKey.startsWith('suiprivkey')) {
    const parsed = decodeSuiPrivateKey(secretKey);
    return Ed25519Keypair.fromSecretKey(parsed.secretKey);
  }
  return Ed25519Keypair.fromSecretKey(secretKey);
}

export function hasScope(scopes: number, bit: number): boolean {
  return (scopes & bit) !== 0;
}

export function scopesFromFlags(flags: Partial<Record<ScopeName, boolean>>): number {
  let scopes = 0;
  for (const [name, on] of Object.entries(flags) as [ScopeName, boolean | undefined][]) {
    if (on) scopes |= SCOPE_BITS[name];
  }
  return scopes;
}

export function describeScopes(scopes: number): ScopeName[] {
  return (Object.keys(SCOPE_BITS) as ScopeName[]).filter((name) => hasScope(scopes, SCOPE_BITS[name]));
}

export interface AgentPolicy {
  agentCapId: string;
  vaultId: string;
  agentAddress: string;
  scopes: number;
  expiresMs: number;
  revoked: boolean;
}

export type AgentTask = 'append_note' | 'summarize' | 'read_memory';

export function requiredScopesForTask(task: AgentTask): number[] {
  switch (task) {
    case 'append_note':
      return [APPEND_MEMORY];
    case 'summarize':
      return [APPEND_MEMORY];
    case 'read_memory':
      return [READ_MEMORY];
    default:
      return [];
  }
}

/** Summarize additionally needs at least one of READ_VAULT or READ_MEMORY. */
export function assertAgentAllowed(
  policy: AgentPolicy,
  request: {
    task: AgentTask;
    now?: number;
    sender?: string;
    vaultId?: string;
    sourceDomain?: 'vault' | 'memory';
  },
): void {
  if (policy.revoked) {
    throw new AgentPolicyError('revoked', 'This strawman agent has been revoked.');
  }
  const now = request.now ?? Date.now();
  if (now >= policy.expiresMs) {
    throw new AgentPolicyError('expired', 'This strawman agent has expired.');
  }
  if (request.vaultId && request.vaultId !== policy.vaultId) {
    throw new AgentPolicyError('vault', 'AgentCap does not belong to this vault.');
  }
  if (request.sender && request.sender.toLowerCase() !== policy.agentAddress.toLowerCase()) {
    throw new AgentPolicyError('agent', 'Transaction sender is not the strawman address.');
  }
  for (const bit of requiredScopesForTask(request.task)) {
    if (!hasScope(policy.scopes, bit)) {
      throw new AgentPolicyError('scope', 'This agent is not allowed to perform that action.');
    }
  }
  if (request.task === 'summarize') {
    const domain = request.sourceDomain ?? 'vault';
    const needed = domain === 'memory' ? READ_MEMORY : READ_VAULT;
    if (!hasScope(policy.scopes, needed)) {
      throw new AgentPolicyError('scope', `This agent cannot read ${domain} data.`);
    }
  }
}

export function defaultExpiryMs(now = Date.now(), days = 7): number {
  return now + days * 24 * 60 * 60 * 1000;
}
