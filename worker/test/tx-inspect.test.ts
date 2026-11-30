import { describe, expect, it } from 'vitest';
import worker from '../src/index';

const inspect = (body: unknown) =>
  worker.fetch(
    new Request('http://localhost:8787/api/tx/inspect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );

describe('POST /api/tx/inspect', () => {
  it('previews a canonical gasless USDC transfer', async () => {
    const res = await inspect({
      sender: '0x1',
      recipient: '0x2',
      amountBaseUnits: '1000000',
      network: 'mainnet',
    });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      ok: boolean;
      preview: {
        amount: string;
        target: string;
        networkFee: string;
        digest: string;
        permission: string;
      };
    };
    expect(body.ok).toBe(true);
    expect(body.preview.amount).toBe('1.00 USDC');
    expect(body.preview.target).toBe('0x2::balance::send_funds');
    expect(body.preview.networkFee).toBe('$0.00 (Gas Sponsored)');
    expect(body.preview.permission).toContain('no token approvals');
    expect(body.preview.digest).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it('rejects unknown coin types, drain targets, and spoofed names', async () => {
    const coin = await inspect({
      sender: '0x1',
      recipient: '0x2',
      amountBaseUnits: '1000000',
      coinType: '0xevil::usdc::USDC',
    });
    expect(coin.status).toBe(400);
    expect(await coin.json()).toMatchObject({ ok: false, code: 'UNKNOWN_COIN_TYPE' });

    const target = await inspect({
      sender: '0x1',
      recipient: '0x2',
      amountBaseUnits: '1000000',
      target: '0x2::coin::approve',
    });
    expect(target.status).toBe(400);
    expect(await target.json()).toMatchObject({ ok: false, code: 'INVALID_TARGET' });

    const spoof = await inspect({
      sender: '0x1',
      recipient: 'vita\u200Blik.eth',
      recipientAddress: '0x2',
      amountBaseUnits: '1000000',
    });
    expect(spoof.status).toBe(400);
    expect(await spoof.json()).toMatchObject({ ok: false, code: 'NAME_REJECTED' });

    const poison = await inspect({
      sender: '0x1',
      recipient: '0xabcdef01ffffffffffffffffffffffffffffffffffffffffffffffff23456789',
      amountBaseUnits: '1000000',
      knownAddresses: ['0xabcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789'],
    });
    expect(poison.status).toBe(400);
    expect(await poison.json()).toMatchObject({ ok: false, code: 'ADDRESS_POISONING' });
  });

  it('matches the Rust 10,000-unit official digest', async () => {
    const res = await inspect({ sender: '0x1', recipient: '0x2', amountBaseUnits: '10000' });
    expect(res.status).toBe(200);
    const body = await res.json() as { preview: { digest: string } };
    expect(body.preview.digest).toBe(
      '0xbbdcacd3c593d7aab7d3c9f42c4394a2f7b3e5e32a4d3a8dd5dfb2f706b2e145',
    );
  });

  it('attaches a firewall verdict, risk score, and always requires human approval', async () => {
    const safe = await inspect({
      sender: '0x1',
      recipient: '0x2',
      amountBaseUnits: '1000000',
      network: 'mainnet',
      firewallPolicy: {
        firstTimeRecipient: false,
        trustedRecipients: ['0x2'],
        perTxCapBaseUnits: '50000000',
        dailyCapBaseUnits: '200000000',
        dailySpentBaseUnits: '0',
      },
    });
    expect(safe.status).toBe(200);
    const safeBody = await safe.json() as {
      ok: boolean;
      verdict: string;
      riskScore: number;
      humanApprovalRequired: boolean;
      humanApproval: { required: boolean };
      firewall: { decision: string; labels: string[] };
    };
    expect(safeBody.ok).toBe(true);
    expect(safeBody.verdict).toBe('allow');
    expect(safeBody.riskScore).toBeLessThan(20);
    expect(safeBody.humanApprovalRequired).toBe(true);
    expect(safeBody.humanApproval.required).toBe(true);
    expect(safeBody.firewall.decision).toBe('allow');

    const oversized = await inspect({
      sender: '0x1',
      recipient: '0x2',
      amountBaseUnits: '500000000',
      firewallPolicy: {
        firstTimeRecipient: true,
        trustedRecipients: [],
        perTxCapBaseUnits: '50000000',
        dailyCapBaseUnits: '200000000',
        dailySpentBaseUnits: '0',
      },
    });
    expect(oversized.status).toBe(200);
    const overBody = await oversized.json() as {
      ok: boolean;
      verdict: string;
      riskScore: number;
      humanApprovalRequired: boolean;
      firewall: { decision: string; labels: string[] };
    };
    expect(overBody.ok).toBe(true);
    expect(overBody.verdict).toBe('block');
    expect(overBody.riskScore).toBeGreaterThanOrEqual(80);
    expect(overBody.humanApprovalRequired).toBe(true);
    expect(overBody.firewall.decision).toBe('block');
    expect(overBody.firewall.labels).toEqual(expect.arrayContaining([
      'Over per-transaction cap',
      'Daily cap exceeded',
      'First-time recipient',
    ]));

    const poison = await inspect({
      sender: '0x1',
      recipient: '0xabcdef01ffffffffffffffffffffffffffffffffffffffffffffffff23456789',
      amountBaseUnits: '1000000',
      knownAddresses: ['0xabcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789'],
      firewallPolicy: {
        firstTimeRecipient: true,
        trustedRecipients: ['0xabcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789'],
      },
    });
    expect(poison.status).toBe(400);
    const poisonBody = await poison.json() as {
      ok: boolean;
      code: string;
      verdict: string;
      riskScore: number;
      humanApprovalRequired: boolean;
    };
    expect(poisonBody).toMatchObject({ ok: false, code: 'ADDRESS_POISONING', verdict: 'block', humanApprovalRequired: true });
    expect(poisonBody.riskScore).toBeGreaterThanOrEqual(90);
  });
});
