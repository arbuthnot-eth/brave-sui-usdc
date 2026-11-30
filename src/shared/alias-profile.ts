/**
 * Resolve the signed-in Sui alias (Sui address + .sui / .eth username)
 * and compare live ENS records against Ika dWallets it controls.
 */
import { getConfiguredBridgeUrl, getDefaultNetwork } from './config';
import {
  buildEnsMultichainRecords,
  displaySuiAlias,
  EnsResolutionError,
  isEnsName,
  normalizeEnsName,
  resolveEnsUniversal,
  reverseResolveEns,
  type EnsMultichainRecords,
  type IkaDerivedAddresses,
  type SuiAlias,
} from './ens';
import type { ExtRequest } from './messages';
import { loadStoredSession, saveStoredSession } from './session';
import { prepareEnsSyncPayload } from './ens-update';
import { resolveRecipient } from './suins';

export interface AliasProfile {
  alias: SuiAlias;
  displayName: string;
  ensRecords: EnsMultichainRecords;
}

export async function resolveOwnAlias(opts: {
  address: string;
  ika?: IkaDerivedAddresses;
  ensName?: string;
  suinsName?: string;
  workerBaseUrl?: string;
}): Promise<AliasProfile> {
  const rawBase = opts.workerBaseUrl ?? getConfiguredBridgeUrl();
  const workerBaseUrl = rawBase ? rawBase.replace(/\/+$/, '') : '';
  let ensName = opts.ensName?.trim() || undefined;
  const suinsName = opts.suinsName?.trim() || undefined;

  if (!ensName && workerBaseUrl) {
    const candidates = [opts.ika?.ethAddress, opts.address].filter((value): value is string => Boolean(value));
    for (const candidate of candidates) {
      try {
        const reversed = await reverseResolveEns(candidate, workerBaseUrl);
        if (reversed.name && isEnsName(reversed.name)) {
          ensName = reversed.name;
          break;
        }
      } catch (error) {
        if (error instanceof EnsResolutionError && (error.code === 'not-found' || error.code === 'invalid')) continue;
        break;
      }
    }
  }

  let ens: Parameters<typeof buildEnsMultichainRecords>[0]['ens'];
  if (ensName && workerBaseUrl) {
    try {
      ens = await resolveEnsUniversal(ensName, workerBaseUrl);
      ensName = ens.name || ensName;
    } catch {
      ens = { name: ensName };
    }
  }

  const alias: SuiAlias = { address: opts.address, ensName, suinsName };
  return {
    alias,
    displayName: displaySuiAlias(alias),
    ensRecords: buildEnsMultichainRecords({
      suiAddress: opts.address,
      alias: displaySuiAlias(alias),
      ika: opts.ika,
      ens,
    }),
  };
}

export type EnsWalletRequest = Extract<
  ExtRequest,
  | { type: 'RESOLVE_SUINS' }
  | { type: 'RESOLVE_RECIPIENT' }
  | { type: 'RESOLVE_ENS' }
  | { type: 'RESOLVE_OWN_ALIAS' }
  | { type: 'LINK_ENS_NAME' }
  | { type: 'PREPARE_ENS_SYNC' }
>;

export async function handleEnsWalletRequest(
  request: EnsWalletRequest,
  opts?: { workerBaseUrl?: string },
): Promise<unknown> {
  const stored = await loadStoredSession();
  const network = stored.network ?? getDefaultNetwork();
  const workerBaseUrl = opts?.workerBaseUrl ?? getConfiguredBridgeUrl();

  if (request.type === 'RESOLVE_SUINS' || request.type === 'RESOLVE_RECIPIENT') {
    const input = request.type === 'RESOLVE_SUINS' ? request.name : request.input;
    return { address: await resolveRecipient(input, network, { workerBaseUrl }) };
  }
  if (request.type === 'RESOLVE_ENS') {
    if (!workerBaseUrl) throw new Error('Set the HTTPS Worker URL to resolve ENS names.');
    return resolveEnsUniversal(request.name, workerBaseUrl);
  }
  if (request.type === 'PREPARE_ENS_SYNC') {
    const records = stored.ensRecords;
    if (!records) throw new Error('Resolve your ENS name first so Ika dWallet records can be compared.');
    if (!records.readyToPublish) throw new Error('ENS records already match the Sui-controlled Ika dWallets.');
    return prepareEnsSyncPayload({
      records,
      name: stored.ensName ?? stored.account?.ensName ?? records.alias,
      resolver: records.resolver,
      from: stored.ika?.ethAddress,
      workerBaseUrl,
    });
  }
  if (request.type === 'LINK_ENS_NAME') {
    const name = request.name?.trim() ? normalizeEnsName(request.name) : undefined;
    if (name && !isEnsName(name)) throw new Error('Enter a valid ENS name.');
    const account = stored.account ? { ...stored.account, ensName: name } : stored.account;
    await saveStoredSession({ ensName: name, account });
    if (!stored.account?.address) return { ensName: name };
    return refreshOwnAlias({
      address: stored.account.address,
      ika: stored.ika,
      ensName: name,
      suinsName: stored.suinsName ?? stored.account.suinsName,
      workerBaseUrl,
    });
  }

  if (!stored.account?.address) throw new Error('Sign in first.');
  return refreshOwnAlias({
    address: stored.account.address,
    ika: stored.ika,
    ensName: stored.ensName ?? stored.account.ensName,
    suinsName: stored.suinsName ?? stored.account.suinsName,
    workerBaseUrl,
  });
}

async function refreshOwnAlias(opts: {
  address: string;
  ika?: IkaDerivedAddresses;
  ensName?: string;
  suinsName?: string;
  workerBaseUrl?: string;
}): Promise<AliasProfile> {
  const profile = await resolveOwnAlias(opts);
  const stored = await loadStoredSession();
  const account = stored.account
    ? { ...stored.account, ensName: profile.alias.ensName, suinsName: profile.alias.suinsName }
    : stored.account;
  await saveStoredSession({
    ensName: profile.alias.ensName,
    suinsName: profile.alias.suinsName,
    ensRecords: profile.ensRecords,
    account,
    ika: stored.ika
      ? { ...stored.ika, ownerAddress: opts.address, ownerAlias: profile.displayName }
      : stored.ika,
  });
  return profile;
}
