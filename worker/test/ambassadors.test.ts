import { afterEach, describe, expect, it } from 'vitest';
import { MIN_USDC_BASE_UNITS } from '../../src/shared/config';
import { createBounty, resetAmbassadorStore } from '../src/ambassadors';
import worker from '../src/index';

const env = {} as Env;
const sui = '0x' + '69'.repeat(32);

afterEach(() => {
  resetAmbassadorStore();
});

async function post(path: string, body: unknown, status?: number) {
  const res = await worker.fetch(new Request(`http://localhost:8787${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }), env);
  if (status) expect(res.status).toBe(status);
  return res.json() as Promise<Record<string, unknown>>;
}

describe('ambassador bounty worker routes', () => {
  it('registers an ambassador, lists them, and creates a PR-verified bounty', async () => {
    const registered = await post('/api/ambassadors/register', {
      handle: '@Ada',
      ensOrSuiAlias: 'ada.eth',
      resolvedSuiAddress: sui,
      githubUsername: 'ada-wallet',
      evmAddress: '0x' + 'aa'.repeat(20),
    }, 200) as { ok: boolean; ambassador: { handle: string; resolvedSuiAddress: string; chains: string[] } };
    expect(registered.ok).toBe(true);
    expect(registered.ambassador.handle).toBe('ada');
    expect(registered.ambassador.resolvedSuiAddress).toBe(sui);
    expect(registered.ambassador.chains).toContain('sui');

    const listed = await (await worker.fetch(new Request('http://localhost:8787/api/ambassadors'), env)).json() as { ok: boolean; ambassadors: unknown[]; bounties: unknown[] };
    expect(listed.ok).toBe(true);
    expect(listed.ambassadors).toHaveLength(1);

    const bounty = await createBounty({
      ambassadorHandle: 'ada',
      prUrl: 'https://github.com/brave/brave-core/pull/4242',
      amountUsdcUnits: '250000',
    }, env, {
      fetchImpl: (async (input) => {
        expect(String(input)).toBe('https://api.github.com/repos/brave/brave-core/pulls/4242');
        return new Response(JSON.stringify({
          title: 'Add gasless Sui USDC send',
          state: 'open',
          merged: false,
          html_url: 'https://github.com/brave/brave-core/pull/4242',
        }));
      }) as typeof fetch,
    });
    expect(bounty.status).toBe('pr_verified');
    expect(bounty.prTitle).toBe('Add gasless Sui USDC send');
    expect(bounty.githubRepo).toBe('brave-core');
  });

  it('prepares an unsigned payout and records a paid digest plus Walrus receipt', async () => {
    await post('/api/ambassadors/register', { handle: 'ada', ensOrSuiAlias: sui, githubUsername: 'ada' }, 200);
    const created = await post('/api/bounties/create', {
      ambassadorHandle: 'ada',
      prUrl: 'https://github.com/arbuthnot-eth/brave-sui-usdc/pull/11',
      amountUsdc: '1.25',
    }, 201) as { bounty: { id: string; status: string; amountUsdcUnits: string } };
    expect(BigInt(created.bounty.amountUsdcUnits)).toBeGreaterThanOrEqual(MIN_USDC_BASE_UNITS);

    const prepared = await post(`/api/bounties/${created.bounty.id}/prepare-payout`, {}, 200) as {
      plan: { autoSign: boolean; gasless: boolean; resolvedSuiAddress: string; auditReceipt: { llc: string } };
      bounty: { status: string };
    };
    expect(prepared.plan.autoSign).toBe(false);
    expect(prepared.plan.gasless).toBe(true);
    expect(prepared.plan.resolvedSuiAddress).toBe(sui);
    expect(prepared.plan.auditReceipt.llc).toBe('Ohio LLC');
    expect(prepared.bounty.status).toBe('ready_to_pay');

    const digest = '0x' + 'ab'.repeat(32);
    const paid = await post(`/api/bounties/${created.bounty.id}/mark-paid`, {
      txDigest: digest,
      walrusReceiptBlobId: 'walrus-bounty-receipt-1',
    }, 200) as { bounty: { status: string; txDigest: string; walrusReceiptBlobId: string } };
    expect(paid.bounty.status).toBe('paid');
    expect(paid.bounty.txDigest).toBe(digest);
    expect(paid.bounty.walrusReceiptBlobId).toBe('walrus-bounty-receipt-1');
  });
});

describe('ambassador MCP tools', () => {
  it('lists bounties and prepares a payout through tools/call', async () => {
    await post('/api/ambassadors/register', { handle: 'ada', ensOrSuiAlias: sui, githubUsername: 'ada' }, 200);
    const created = await post('/api/bounties/create', {
      ambassadorHandle: 'ada',
      prUrl: 'https://github.com/brave/brave-core/pull/9',
      amountUsdcUnits: MIN_USDC_BASE_UNITS.toString(),
    }, 201) as { bounty: { id: string } };

    const listed = await (await worker.fetch(new Request('http://localhost:8787/api/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_ambassador_bounties', arguments: {} } }),
    }), env)).json() as { result: { structuredContent: { ok: boolean; bounties: unknown[] } } };
    expect(listed.result.structuredContent.ok).toBe(true);
    expect(listed.result.structuredContent.bounties).toHaveLength(1);

    const prepared = await (await worker.fetch(new Request('http://localhost:8787/api/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'prepare_ambassador_payout', arguments: { bountyId: created.bounty.id } },
      }),
    }), env)).json() as { result: { structuredContent: { autoSign: boolean; plan: { method: string } } } };
    expect(prepared.result.structuredContent.autoSign).toBe(false);
    expect(prepared.result.structuredContent.plan.method).toBe('0x2::balance::send_funds');
  });
});
