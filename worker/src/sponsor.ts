import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { SuiGrpcClient } from '@mysten/sui/grpc';
import { Transaction } from '@mysten/sui/transactions';
import {
  DEFAULT_GAS_BUDGET_CAP_MIST,
  DEFAULT_IKA_PACKAGES,
  SponsorValidationError,
  commandsFromTransactionData,
  gasBudgetFromTransactionData,
  validateSponsoredTransaction,
  type SponsorMode,
} from './allowlist';
import { applySponsorTankDebit, assertSponsorTankQuota, TankHttpError } from './gas-tank';

export interface SponsorEnv {
  SPONSOR_PRIVATE_KEY?: string;
  SPONSOR_GAS_BUDGET_CAP_MIST?: string;
  SPONSOR_ENABLE_DKG?: string;
  IKA_ALLOWED_PACKAGES?: string;
  SUI_GRPC_URL_MAINNET?: string;
  SUI_GRPC_URL_TESTNET?: string;
  AGENT_STORE?: KVNamespace;
}

export interface SponsorRequestBody {
  transactionBlockB64: string;
  sender: string;
  network: 'mainnet' | 'testnet';
  mode?: SponsorMode;
  signature?: string;
  /** Tank owner, when the sender is a linked alias or strawman agent. */
  owner?: string;
  agentCapId?: string;
}

export interface RateLimiter {
  hit(key: string, now?: number): boolean;
}

/** Fixed-window limiter: `limit` hits per `periodMs`. */
export function createMemoryRateLimiter(limit: number, periodMs: number): RateLimiter {
  const hits = new Map<string, number[]>();
  return {
    hit(key: string, now = Date.now()): boolean {
      const windowStart = now - periodMs;
      const next = (hits.get(key) ?? []).filter((t) => t > windowStart);
      if (next.length >= limit) {
        hits.set(key, next);
        return false;
      }
      next.push(now);
      hits.set(key, next);
      return true;
    },
  };
}

const defaultLimiter = createMemoryRateLimiter(10, 60_000);

function fromB64(value: string): Uint8Array {
  const bin = atob(value.trim());
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toB64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function grpcUrl(network: 'mainnet' | 'testnet', env: SponsorEnv): string {
  if (network === 'testnet') {
    return env.SUI_GRPC_URL_TESTNET ?? 'https://fullnode.testnet.sui.io:443';
  }
  return env.SUI_GRPC_URL_MAINNET ?? 'https://fullnode.mainnet.sui.io:443';
}

function budgetCap(env: SponsorEnv): bigint {
  if (env.SPONSOR_GAS_BUDGET_CAP_MIST) return BigInt(env.SPONSOR_GAS_BUDGET_CAP_MIST);
  return DEFAULT_GAS_BUDGET_CAP_MIST;
}

function ikaPackages(env: SponsorEnv): string[] {
  if (env.IKA_ALLOWED_PACKAGES) {
    return env.IKA_ALLOWED_PACKAGES.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return [...DEFAULT_IKA_PACKAGES];
}

export function inspectTransactionBytes(txBytes: Uint8Array): {
  commands: unknown[];
  gasBudget: bigint | null;
  sender?: string;
} {
  const tx = Transaction.from(txBytes);
  const data = tx.getData();
  return {
    commands: commandsFromTransactionData(data),
    gasBudget: gasBudgetFromTransactionData(data),
    sender: (data as { sender?: string }).sender,
  };
}

export function validateSponsorRequest(
  body: SponsorRequestBody,
  env: SponsorEnv,
  txBytes: Uint8Array,
): void {
  if (!body.sender || !/^0x[0-9a-fA-F]+$/.test(body.sender)) {
    throw new SponsorValidationError('A valid sender address is required.');
  }
  if (body.network !== 'mainnet' && body.network !== 'testnet') {
    throw new SponsorValidationError('network must be mainnet or testnet.');
  }
  const mode = body.mode ?? 'usdc';
  if (mode === 'dkg' && env.SPONSOR_ENABLE_DKG !== 'true') {
    throw new SponsorValidationError('Ika DKG sponsorship is disabled on this Worker.');
  }
  const inspected = inspectTransactionBytes(txBytes);
  validateSponsoredTransaction({
    commands: inspected.commands,
    gasBudget: inspected.gasBudget,
    sender: body.sender,
    mode,
    network: body.network,
    gasBudgetCapMist: budgetCap(env),
    ikaPackages: ikaPackages(env),
  });
}

export async function sponsorTransaction(
  body: SponsorRequestBody,
  env: SponsorEnv,
  opts?: { clientIp?: string; limiter?: RateLimiter },
): Promise<{ signature: string; transactionBlockB64: string; digest?: string; sponsorAddress: string }> {
  if (!body.transactionBlockB64) {
    throw new SponsorValidationError('transactionBlockB64 is required.');
  }

  const limiter = opts?.limiter ?? defaultLimiter;
  const senderKey = `sender:${body.sender.toLowerCase()}`;
  const ipKey = opts?.clientIp ? `ip:${opts.clientIp}` : null;
  if (!limiter.hit(senderKey) || (ipKey && !limiter.hit(ipKey))) {
    throw new SponsorValidationError('Sponsor rate limit exceeded. Try again in a minute.');
  }

  const txBytes = fromB64(body.transactionBlockB64);
  validateSponsorRequest(body, env, txBytes);

  const inspectedQuota = inspectTransactionBytes(txBytes);
  const quotaBudget = inspectedQuota.gasBudget && inspectedQuota.gasBudget > 0n ? inspectedQuota.gasBudget : budgetCap(env);
  await assertSponsorTankQuota({
    sender: body.sender,
    owner: body.owner,
    agentCapId: body.agentCapId,
    amountMist: quotaBudget,
    kind: 'sui-gas',
  }, env);

  if (!env.SPONSOR_PRIVATE_KEY) {
    throw new SponsorValidationError(
      'Sponsor key is not configured. Set SPONSOR_PRIVATE_KEY as a Wrangler secret.',
    );
  }

  const keypair = Ed25519Keypair.fromSecretKey(env.SPONSOR_PRIVATE_KEY);
  const sponsorAddress = keypair.getPublicKey().toSuiAddress();
  const client = new SuiGrpcClient({
    network: body.network,
    baseUrl: grpcUrl(body.network, env),
  });

  const cap = budgetCap(env);
  const inspected = inspectTransactionBytes(txBytes);
  const budget = inspected.gasBudget && inspected.gasBudget > 0n ? inspected.gasBudget : cap;

  const coins = await client.listCoins({ owner: sponsorAddress, coinType: '0x2::sui::SUI', limit: 5 });
  const gas = coins.objects[0];
  if (!gas) {
    throw new SponsorValidationError('The sponsor address has no SUI coins to attach as gas.');
  }

  await applySponsorTankDebit({
    sender: body.sender,
    owner: body.owner,
    agentCapId: body.agentCapId,
    amountMist: budget,
    kind: 'sui-gas',
  }, env);

  const tx = Transaction.from(txBytes);
  tx.setSender(body.sender);
  tx.setGasOwner(sponsorAddress);
  tx.setGasPayment([{ objectId: gas.objectId, version: gas.version, digest: gas.digest }]);
  tx.setGasBudget(budget);

  const bytes = await tx.build({ client });
  const signed = await keypair.signTransaction(bytes);
  return {
    signature: signed.signature,
    transactionBlockB64: toB64(bytes),
    sponsorAddress,
  };
}

export function errorStatus(error: unknown): number {
  const message = error instanceof Error ? error.message : String(error);
  if (/rate limit/i.test(message)) return 429;
  if (/not configured/i.test(message)) return 503;
  if (error instanceof TankHttpError) return error.status;
  if (/Tank budget exceeded|spend cap exceeded|Insufficient tank/i.test(message)) return 403;
  if (error instanceof SponsorValidationError) return 400;
  return 500;
}
