/**
 * Personal Gas & IKA Tank persistence and HTTP handlers.
 * Stored at `tank:<ownerSuiAddress>` in AGENT_STORE, with an in-memory
 * fallback for tests and local runs without the KV binding.
 */
import {
  createGasIkaTank,
  chargeMonthlyQuota,
  creditTopUp,
  debitTank,
  linkAliasToTank,
  normalizeSuiAddress,
  parseUnits,
  publicTank,
  quoteUsdcTopUp,
  quoteUsdcTopUpWithVenues,
  tankAliasIndexKey,
  tankKvKey,
  type GasIkaTank,
  type PublicGasIkaTank,
  type TankAliasKind,
  type TankDebitKind,
  type TankTopUpQuote,
} from '../../src/shared/gas-tank';

export interface TankStoreEnv {
  AGENT_STORE?: KVNamespace;
}

const memoryTanks = new Map<string, string>();

export function resetMemoryTanks(): void {
  memoryTanks.clear();
}

export function tankStoreMode(env?: TankStoreEnv | null): 'kv' | 'memory' {
  return env?.AGENT_STORE ? 'kv' : 'memory';
}

async function storeGet(env: TankStoreEnv | undefined, key: string): Promise<string | null> {
  if (env?.AGENT_STORE) return env.AGENT_STORE.get(key);
  return memoryTanks.get(key) ?? null;
}

async function storePut(env: TankStoreEnv | undefined, key: string, value: string): Promise<void> {
  if (env?.AGENT_STORE) {
    await env.AGENT_STORE.put(key, value);
    return;
  }
  memoryTanks.set(key, value);
}


export async function loadTank(owner: string, env?: TankStoreEnv): Promise<GasIkaTank | null> {
  const raw = await storeGet(env, tankKvKey(owner));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as GasIkaTank;
    if (parsed?.version !== 1 || !parsed.ownerSuiAddress) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function saveTank(tank: GasIkaTank, env?: TankStoreEnv): Promise<GasIkaTank> {
  await storePut(env, tankKvKey(tank.ownerSuiAddress), JSON.stringify(tank));
  for (const alias of tank.aliases) {
    await storePut(env, tankAliasIndexKey(alias.id), tank.ownerSuiAddress);
  }
  return tank;
}

export async function resolveTankOwner(spender: string, env?: TankStoreEnv, explicitOwner?: string): Promise<string | null> {
  if (explicitOwner) return normalizeSuiAddress(explicitOwner);
  try {
    const asOwner = await loadTank(spender, env);
    if (asOwner) return asOwner.ownerSuiAddress;
  } catch {
    /* spender may not be a Sui address */
  }
  const indexed = await storeGet(env, tankAliasIndexKey(spender));
  return indexed;
}

export async function getPublicTank(owner: string, env?: TankStoreEnv): Promise<PublicGasIkaTank | null> {
  const tank = await loadTank(owner, env);
  return tank ? publicTank(tank) : null;
}

export interface ConfigureTankBody {
  ownerSuiAddress?: string;
  monthlyBudgetUsdcUnits?: string | number;
  suiBps?: number;
  ikaBps?: number;
  presignTarget?: number;
  autoTopUpThresholdUsdcUnits?: string | number;
}

export async function configureTank(body: ConfigureTankBody, env?: TankStoreEnv, now = Date.now()): Promise<PublicGasIkaTank> {
  const owner = normalizeSuiAddress(body.ownerSuiAddress ?? '');
  const existing = await loadTank(owner, env) ?? undefined;
  const tank = createGasIkaTank({
    ownerSuiAddress: owner,
    monthlyBudgetUsdcUnits: String(body.monthlyBudgetUsdcUnits ?? existing?.monthlyBudgetUsdcUnits ?? '0'),
    suiBps: body.suiBps,
    ikaBps: body.ikaBps,
    presignTarget: body.presignTarget,
    autoTopUpThresholdUsdcUnits: body.autoTopUpThresholdUsdcUnits != null
      ? String(body.autoTopUpThresholdUsdcUnits)
      : undefined,
  }, now, existing);
  await saveTank(tank, env);
  return publicTank(tank);
}

export async function quoteTankTopUp(body: {
  ownerSuiAddress?: string;
  usdcUnits?: string | number;
  suiBps?: number;
  ikaBps?: number;
}, env?: TankStoreEnv): Promise<{ ok: true; quote: TankTopUpQuote; tank?: PublicGasIkaTank }> {
  const tank = body.ownerSuiAddress ? await loadTank(body.ownerSuiAddress, env) : null;
  const suiBps = body.suiBps ?? tank?.suiBps ?? undefined;
  const ikaBps = body.ikaBps ?? tank?.ikaBps ?? undefined;
  const usdc = parseUnits(
    body.usdcUnits != null ? String(body.usdcUnits) : (tank?.monthlyBudgetUsdcUnits ?? '0'),
    'top-up',
  );
  const quote = await quoteUsdcTopUpWithVenues(usdc, { suiBps: suiBps ?? 3000, ikaBps: ikaBps ?? 7000 });
  return { ok: true, quote, tank: tank ? publicTank(tank) : undefined };
}

export async function linkTankAlias(body: {
  ownerSuiAddress?: string;
  kind?: TankAliasKind;
  id?: string;
  label?: string;
  spendCapUsdcUnits?: string | number;
}, env?: TankStoreEnv, now = Date.now()): Promise<PublicGasIkaTank> {
  const owner = normalizeSuiAddress(body.ownerSuiAddress ?? '');
  const tank = await loadTank(owner, env);
  if (!tank) throw new TankHttpError('Configure a Gas & IKA Tank before linking an alias.', 404);
  if (!body.kind || !body.id) throw new TankHttpError('kind and id are required.', 400);
  const next = linkAliasToTank(tank, {
    kind: body.kind,
    id: body.id,
    label: body.label,
    spendCapUsdcUnits: body.spendCapUsdcUnits != null ? String(body.spendCapUsdcUnits) : undefined,
  }, now);
  await saveTank(next, env);
  return publicTank(next);
}

export async function applyTankTopUp(body: {
  ownerSuiAddress?: string;
  usdcUnits?: string | number;
  quote?: TankTopUpQuote;
}, env?: TankStoreEnv, now = Date.now()): Promise<PublicGasIkaTank> {
  const owner = normalizeSuiAddress(body.ownerSuiAddress ?? '');
  const tank = await loadTank(owner, env);
  if (!tank) throw new TankHttpError('Configure a Gas & IKA Tank before recording a top-up.', 404);
  const quote = body.quote ?? quoteUsdcTopUp(
    parseUnits(body.usdcUnits != null ? String(body.usdcUnits) : tank.monthlyBudgetUsdcUnits, 'top-up'),
    { suiBps: tank.suiBps, ikaBps: tank.ikaBps },
  );
  const next = creditTopUp(tank, quote, now);
  await saveTank(next, env);
  return publicTank(next);
}

export class TankHttpError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'TankHttpError';
    this.status = status;
  }
}


/** Dry-run a sponsor debit. No-ops when no tank exists; throws TankHttpError if quota would fail. */
export async function assertSponsorTankQuota(
  input: {
    sender: string;
    owner?: string;
    agentCapId?: string;
    amountMist: bigint;
    usdcCostUnits?: bigint;
    kind?: TankDebitKind;
  },
  env?: TankStoreEnv,
  now = Date.now(),
): Promise<void> {
  const spender = (input.agentCapId ?? input.sender).trim();
  const owner = await resolveTankOwner(spender, env, input.owner)
    ?? await resolveTankOwner(input.sender, env);
  if (!owner) return;
  const tank = await loadTank(owner, env);
  if (!tank) return;
  const who = (() => {
    try {
      return normalizeSuiAddress(spender) === tank.ownerSuiAddress ? tank.ownerSuiAddress : spender;
    } catch {
      return spender;
    }
  })();
  try {
    debitTank(tank, {
      spender: who,
      kind: input.kind ?? 'sui-gas',
      amount: input.amountMist,
      usdcCostUnits: input.usdcCostUnits,
    }, now);
  } catch (error) {
    throw new TankHttpError(error instanceof Error ? error.message : String(error), 403);
  }
}

/**
 * Debit the owner's tank when a sponsored request comes from the owner
 * or a linked alias / strawman agent. No-ops when no tank is configured.
 */
export async function applySponsorTankDebit(
  input: {
    sender: string;
    owner?: string;
    agentCapId?: string;
    amountMist: bigint;
    usdcCostUnits?: bigint;
    kind?: TankDebitKind;
  },
  env?: TankStoreEnv,
  now = Date.now(),
): Promise<PublicGasIkaTank | null> {
  const spender = (input.agentCapId ?? input.sender).trim();
  const owner = await resolveTankOwner(spender, env, input.owner);
  if (!owner) {
    const bySender = await resolveTankOwner(input.sender, env);
    if (!bySender) return null;
    return applySponsorTankDebit({ ...input, owner: bySender, agentCapId: undefined }, env, now);
  }
  const tank = await loadTank(owner, env);
  if (!tank) return null;
  try {
    const next = debitTank(tank, {
      spender: isOwner(tank, spender) ? tank.ownerSuiAddress : spender,
      kind: input.kind ?? 'sui-gas',
      amount: input.amountMist,
      usdcCostUnits: input.usdcCostUnits,
    }, now);
    await saveTank(next, env);
    return publicTank(next);
  } catch (error) {
    throw new TankHttpError(error instanceof Error ? error.message : String(error), 403);
  }
}

function isOwner(tank: GasIkaTank, spender: string): boolean {
  try {
    return normalizeSuiAddress(spender) === tank.ownerSuiAddress;
  } catch {
    return false;
  }
}


export async function chargeTankMonthlyQuota(
  input: { sender: string; owner?: string; agentCapId?: string; usdcCostUnits: bigint },
  env?: TankStoreEnv,
  now = Date.now(),
): Promise<PublicGasIkaTank | null> {
  const spender = (input.agentCapId ?? input.sender).trim();
  const owner = await resolveTankOwner(spender, env, input.owner)
    ?? await resolveTankOwner(input.sender, env);
  if (!owner) return null;
  const tank = await loadTank(owner, env);
  if (!tank) return null;
  const who = (() => {
    try {
      return normalizeSuiAddress(spender) === tank.ownerSuiAddress ? tank.ownerSuiAddress : spender;
    } catch {
      return spender;
    }
  })();
  try {
    const next = chargeMonthlyQuota(tank, who, input.usdcCostUnits, now);
    await saveTank(next, env);
    return publicTank(next);
  } catch (error) {
    throw new TankHttpError(error instanceof Error ? error.message : String(error), 403);
  }
}

export function tankErrorStatus(error: unknown): number {
  if (error instanceof TankHttpError) return error.status;
  const message = error instanceof Error ? error.message : String(error);
  if (/not found|before linking|before recording/i.test(message)) return 404;
  if (/exceeded|Insufficient|not the tank owner/i.test(message)) return 403;
  return 400;
}
