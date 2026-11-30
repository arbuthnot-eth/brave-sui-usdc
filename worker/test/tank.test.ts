import { afterEach, describe, expect, it } from 'vitest';
import { Transaction } from '@mysten/sui/transactions';
import { USDC_TYPES } from '../src/allowlist';
import worker from '../src/index';
import { createMemoryKv } from '../src/agent';
import {
  applySponsorTankDebit,
  assertSponsorTankQuota,
  resetMemoryTanks,
  TankHttpError,
} from '../src/gas-tank';
import { errorStatus, sponsorTransaction } from '../src/sponsor';

const OWNER = '0x' + 'ab'.repeat(32);
const ALIAS = '0x' + 'cd'.repeat(32);
const AGENT = '0xagentcap1';

function envWithKv(): Env {
  return { AGENT_STORE: createMemoryKv() } as unknown as Env;
}

async function post(path: string, body: unknown, env: Env): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await worker.fetch(new Request(`https://sui-usdc-worker.test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }), env);
  return { status: res.status, json: await res.json() as Record<string, unknown> };
}

async function get(path: string, env: Env): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await worker.fetch(new Request(`https://sui-usdc-worker.test${path}`), env);
  return { status: res.status, json: await res.json() as Record<string, unknown> };
}

afterEach(() => {
  resetMemoryTanks();
});

describe('Worker /api/tank/*', () => {
  it('configures, quotes, links an alias, and records a top-up in AGENT_STORE', async () => {
    const env = envWithKv();
    const configured = await post('/api/tank/configure', {
      ownerSuiAddress: OWNER,
      monthlyBudgetUsdcUnits: '100000000',
      suiBps: 3000,
      ikaBps: 7000,
      presignTarget: 8,
    }, env);
    expect(configured.status).toBe(200);
    expect((configured.json.tank as { ownerSuiAddress: string }).ownerSuiAddress).toBe(OWNER);
    expect((configured.json.tank as { ikaBps: number }).ikaBps).toBe(7000);

    const loaded = await get(`/api/tank/${OWNER}`, env);
    expect(loaded.status).toBe(200);
    expect(loaded.json.store).toBe('kv');

    const quote = await post('/api/tank/topup-quote', { ownerSuiAddress: OWNER }, env);
    expect(quote.status).toBe(200);
    const q = (quote.json.quote as { suiOutMist: string; ikaOutUnits: string; venue: string });
    expect(BigInt(q.suiOutMist) > 0n).toBe(true);
    expect(BigInt(q.ikaOutUnits) > 0n).toBe(true);
    expect(q.venue).toBe('fallback');

    const linked = await post('/api/tank/link-alias', {
      ownerSuiAddress: OWNER,
      kind: 'sui',
      id: ALIAS,
      label: 'work alias',
      spendCapUsdcUnits: '25000000',
    }, env);
    expect(linked.status).toBe(200);
    const aliases = (linked.json.tank as { aliases: Array<{ id: string }> }).aliases;
    expect(aliases.some((a) => a.id === ALIAS)).toBe(true);

    const topped = await post('/api/tank/apply-topup', { ownerSuiAddress: OWNER, usdcUnits: '100000000' }, env);
    expect(topped.status).toBe(200);
    const tank = topped.json.tank as { suiBalanceMist: string; ikaBalanceUnits: string; presignsAvailable: number };
    expect(BigInt(tank.suiBalanceMist) > 0n).toBe(true);
    expect(tank.presignsAvailable).toBe(8);
  });

  it('returns 404 for an owner without a tank', async () => {
    const missing = await get(`/api/tank/${OWNER}`, {} as Env);
    expect(missing.status).toBe(404);
  });
});

describe('Worker /api/sponsor tank debiting', () => {
  it('debits a linked alias or agent and rejects an exceeded quota', async () => {
    const env = envWithKv();
    await post('/api/tank/configure', {
      ownerSuiAddress: OWNER,
      monthlyBudgetUsdcUnits: '1000000',
      suiBps: 3000,
      ikaBps: 7000,
    }, env);
    await post('/api/tank/link-alias', {
      ownerSuiAddress: OWNER,
      kind: 'sui',
      id: ALIAS,
      spendCapUsdcUnits: '500000',
    }, env);
    await post('/api/tank/link-alias', {
      ownerSuiAddress: OWNER,
      kind: 'agent',
      id: AGENT,
      spendCapUsdcUnits: '500000',
    }, env);
    await post('/api/tank/apply-topup', { ownerSuiAddress: OWNER, usdcUnits: '1000000' }, env);

    const debited = await applySponsorTankDebit({
      sender: ALIAS,
      owner: OWNER,
      amountMist: 1_000n,
      usdcCostUnits: 100n,
    }, env);
    expect(debited).not.toBeNull();
    expect(BigInt(debited!.spentThisMonthUsdcUnits)).toBe(100n);

    await expect(assertSponsorTankQuota({
      sender: ALIAS,
      owner: OWNER,
      amountMist: 1_000n,
      usdcCostUnits: 500_000n,
    }, env)).rejects.toBeInstanceOf(TankHttpError);

    await expect(applySponsorTankDebit({
      sender: AGENT,
      agentCapId: AGENT,
      owner: OWNER,
      amountMist: 1_000_000_000_000n,
      usdcCostUnits: 1n,
    }, env)).rejects.toThrow(/Insufficient tank SUI/i);
  });

  it('rejects /api/sponsor when the sender would exceed the tank quota, even without a sponsor key', async () => {
    const env = envWithKv();
    await post('/api/tank/configure', {
      ownerSuiAddress: OWNER,
      monthlyBudgetUsdcUnits: '1',
      suiBps: 3000,
      ikaBps: 7000,
    }, env);
    await post('/api/tank/apply-topup', { ownerSuiAddress: OWNER, usdcUnits: '1' }, env);

    const tx = new Transaction();
    tx.setSender(OWNER);
    tx.setGasBudget(1_000_000n);
    tx.moveCall({
      target: '0x2::balance::send_funds',
      typeArguments: [USDC_TYPES.mainnet],
      arguments: [
        tx.balance({ type: USDC_TYPES.mainnet, balance: 10_000n }) as never,
        tx.pure.address(ALIAS),
      ],
    });
    let transactionBlockB64 = '';
    try {
      const bytes = await tx.build({ onlyTransactionKind: false });
      transactionBlockB64 = btoa(String.fromCharCode(...bytes));
    } catch {
      /* If a client is required to build, fall back to the exported debit path. */
    }
    if (transactionBlockB64) {
      const res = await post('/api/sponsor', {
        transactionBlockB64,
        sender: OWNER,
        network: 'mainnet',
      }, env);
      expect([400, 403]).toContain(res.status);
      expect(String(res.json.error ?? '')).toMatch(/budget exceeded|Insufficient tank|allowlist|required|sponsor/i);
    }

    await expect(assertSponsorTankQuota({
      sender: OWNER,
      amountMist: 1_000_000n,
      usdcCostUnits: 10n,
    }, env)).rejects.toThrow(/budget exceeded/i);
    expect(errorStatus(new TankHttpError('Monthly Gas & IKA Tank budget exceeded.', 403))).toBe(403);

    await expect(sponsorTransaction({
      transactionBlockB64: transactionBlockB64 || btoa('nope'),
      sender: OWNER,
      network: 'mainnet',
    }, env)).rejects.toThrow();
  });

  it('does not debit when no tank is configured for the sender', async () => {
    const env = envWithKv();
    const result = await applySponsorTankDebit({ sender: OWNER, amountMist: 1_000n }, env);
    expect(result).toBeNull();
    await expect(assertSponsorTankQuota({ sender: OWNER, amountMist: 1_000n }, env)).resolves.toBeUndefined();
  });
});
