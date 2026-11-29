/**
 * Locked-down PTB allowlist for the sponsored-transaction gas station.
 *
 * USDC mode: only Circle USDC transfer / split / merge / send_funds.
 * DKG mode (opt-in): those plus Ika coordinator Move calls.
 * Any use of the gas coin as a command input (tx.gas) is rejected.
 */

export const USDC_TYPES = {
  mainnet:
    '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC',
  testnet:
    '0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC',
} as const;

/** Default hard cap: 0.02 SUI. Configurable via SPONSOR_GAS_BUDGET_CAP_MIST. */
export const DEFAULT_GAS_BUDGET_CAP_MIST = 20_000_000n;

/** Default Ika coordinator package that owns DWalletCap on mainnet (passki). */
export const DEFAULT_IKA_PACKAGES = [
  '0xdd24c62739923fbf582f49ef190b4a007f981ca6eb209ca94f3a8eaf7c611317',
] as const;

const ALLOWED_USDC_MOVE_TARGETS = new Set([
  '0x2::balance::send_funds',
  '0x2::coin::split',
  '0x2::coin::join',
  '0x2::coin::zero',
  '0x2::coin::destroy_zero',
  '0x2::coin::transfer',
  '0x2::pay::split',
  '0x2::pay::split_vec',
  '0x2::pay::join',
  '0x2::pay::join_vec',
  '0x2::pay::transfer',
  '0x2::pay::divide_and_keep',
  '0x2::funds_accumulator::withdraw',
  '0x2::funds_accumulator::withdraw_all',
]);

const ALLOWED_COMMAND_KINDS = new Set([
  'MoveCall',
  'TransferObjects',
  'SplitCoins',
  'MergeCoins',
  '$Intent',
  'Intent',
]);

const ALLOWED_USDC_INTENTS = new Set(['CoinWithBalance', 'Balance']);

export type SponsorMode = 'usdc' | 'dkg';

export interface SponsorValidationInput {
  commands: unknown[];
  gasBudget?: bigint | number | string | null;
  sender?: string | null;
  mode?: SponsorMode;
  network?: 'mainnet' | 'testnet';
  gasBudgetCapMist?: bigint;
  ikaPackages?: string[];
}

export class SponsorValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SponsorValidationError';
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function commandKind(command: unknown): string {
  const rec = asRecord(command);
  const kind = rec.$kind ?? rec.kind ?? rec.commandKind;
  if (typeof kind === 'string') return kind;
  for (const key of Object.keys(rec)) {
    if (key !== '$kind' && ALLOWED_COMMAND_KINDS.has(key) || ['Publish', 'Upgrade', 'MakeMoveVec', 'MergeCoins', 'SplitCoins', 'TransferObjects', 'MoveCall'].includes(key)) {
      if (key !== '$kind') return key;
    }
  }
  return '';
}

function commandBody(command: unknown, kind: string): unknown {
  const rec = asRecord(command);
  return rec[kind] ?? rec.data ?? command;
}

function normalizeType(value: string): string {
  const v = value.trim();
  if (!v.startsWith('0x')) return v;
  const [addr, ...rest] = v.split('::');
  const hex = addr.slice(2).replace(/^0+/, '') || '0';
  return `0x${hex}::${rest.join('::')}`;
}

function normalizePackage(value: string): string {
  const v = value.trim().toLowerCase();
  if (!v.startsWith('0x')) return v;
  const hex = v.slice(2).replace(/^0+/, '') || '0';
  return `0x${hex}`;
}

function collectArguments(value: unknown, out: unknown[]): void {
  if (value == null) return;
  if (Array.isArray(value)) {
    for (const item of value) collectArguments(item, out);
    return;
  }
  if (typeof value === 'object') {
    const rec = asRecord(value);
    if (rec.$kind || rec.kind || rec.GasCoin !== undefined || rec.gasCoin !== undefined) {
      out.push(value);
    }
    for (const nested of Object.values(rec)) collectArguments(nested, out);
  }
}

export function usesGasCoin(value: unknown): boolean {
  const args: unknown[] = [];
  collectArguments(value, args);
  return args.some((arg) => {
    const rec = asRecord(arg);
    const kind = rec.$kind ?? rec.kind;
    if (kind === 'GasCoin' || kind === 'gasCoin') return true;
    if ('GasCoin' in rec) return true;
    return false;
  });
}

function moveTarget(body: unknown): { target: string; packageId: string; typeArguments: string[] } {
  const rec = asRecord(body);
  const target = rec.target;
  if (typeof target === 'string' && target.includes('::')) {
    const [pkg] = target.split('::');
    const typeArguments = Array.isArray(rec.typeArguments)
      ? rec.typeArguments.map(String)
      : Array.isArray(rec.type_arguments)
        ? (rec.type_arguments as unknown[]).map(String)
        : [];
    return { target: normalizeType(target), packageId: normalizePackage(pkg), typeArguments: typeArguments.map(normalizeType) };
  }
  const packageId = String(rec.package ?? rec.packageId ?? rec.package_id ?? '');
  const moduleName = String(rec.module ?? rec.moduleName ?? '');
  const functionName = String(rec.function ?? rec.functionName ?? rec.name ?? '');
  const typeArguments = Array.isArray(rec.typeArguments)
    ? rec.typeArguments.map(String)
    : Array.isArray(rec.type_arguments)
      ? (rec.type_arguments as unknown[]).map(String)
      : [];
  const targetStr = `${packageId}::${moduleName}::${functionName}`;
  return {
    target: normalizeType(targetStr),
    packageId: normalizePackage(packageId),
    typeArguments: typeArguments.map(normalizeType),
  };
}

function allowedUsdcTypes(network?: 'mainnet' | 'testnet'): Set<string> {
  if (network === 'mainnet') return new Set([normalizeType(USDC_TYPES.mainnet)]);
  if (network === 'testnet') return new Set([normalizeType(USDC_TYPES.testnet)]);
  return new Set([normalizeType(USDC_TYPES.mainnet), normalizeType(USDC_TYPES.testnet)]);
}

function parseBudget(value: bigint | number | string | null | undefined): bigint | null {
  if (value === undefined || value === null || value === '') return null;
  try {
    return BigInt(value);
  } catch {
    throw new SponsorValidationError('Gas budget was not a valid integer.');
  }
}

export function validateSponsoredTransaction(input: SponsorValidationInput): { ok: true } {
  const mode = input.mode ?? 'usdc';
  const cap = input.gasBudgetCapMist ?? DEFAULT_GAS_BUDGET_CAP_MIST;
  const budget = parseBudget(input.gasBudget);
  if (budget !== null && budget > cap) {
    throw new SponsorValidationError(
      `Gas budget ${budget} exceeds the sponsor cap of ${cap} MIST.`,
    );
  }
  if (!input.commands || input.commands.length === 0) {
    throw new SponsorValidationError('Transaction has no commands.');
  }

  const usdcTypes = allowedUsdcTypes(input.network);
  const ikaPackages = new Set(
    (input.ikaPackages ?? [...DEFAULT_IKA_PACKAGES]).map(normalizePackage),
  );

  for (const command of input.commands) {
    const kind = commandKind(command);
    if (!kind) {
      throw new SponsorValidationError('Transaction contains an unrecognized command.');
    }
    if (!ALLOWED_COMMAND_KINDS.has(kind)) {
      throw new SponsorValidationError(
        `Command "${kind}" is not allowed on the sponsor allowlist.`,
      );
    }
    if (usesGasCoin(command)) {
      throw new SponsorValidationError(
        'Transactions may not use tx.gas as a command input. The sponsor attaches gas separately.',
      );
    }

    if (kind === '$Intent' || kind === 'Intent') {
      const rec = asRecord(command);
      const body = asRecord(rec.$Intent ?? rec.Intent ?? commandBody(command, kind));
      const name = String(body.name ?? '');
      if (!ALLOWED_USDC_INTENTS.has(name)) {
        throw new SponsorValidationError(`Intent "${name}" is not on the sponsor allowlist.`);
      }
      const intentType = normalizeType(String(asRecord(body.data).type ?? body.type ?? ''));
      if (intentType && !usdcTypes.has(intentType)) {
        throw new SponsorValidationError('Balance intent is not restricted to canonical Circle USDC.');
      }
      continue;
    }

    if (kind === 'MoveCall') {
      const body = commandBody(command, 'MoveCall');
      const { target, packageId, typeArguments } = moveTarget(body);
      if (ALLOWED_USDC_MOVE_TARGETS.has(target)) {
        if (typeArguments.length > 0 && !typeArguments.every((t) => usdcTypes.has(t))) {
          throw new SponsorValidationError(
            `Move call ${target} is not restricted to canonical Circle USDC.`,
          );
        }
        continue;
      }
      if (mode === 'dkg' && ikaPackages.has(packageId)) {
        continue;
      }
      throw new SponsorValidationError(`Move call ${target} is not on the sponsor allowlist.`);
    }
  }

  return { ok: true };
}

export function commandsFromTransactionData(data: unknown): unknown[] {
  const rec = asRecord(data);
  const commands = rec.commands ?? asRecord(rec.transaction).commands ?? asRecord(rec.V1).commands;
  return Array.isArray(commands) ? commands : [];
}

export function gasBudgetFromTransactionData(data: unknown): bigint | null {
  const rec = asRecord(data);
  const gas =
    rec.gasData ?? rec.gas_data ?? asRecord(rec.transaction).gasData ?? asRecord(rec.V1).gasData;
  const budget = asRecord(gas).budget;
  return parseBudget(typeof budget === 'object' && budget !== null ? asRecord(budget).value as string : (budget as string | number | bigint | null));
}
