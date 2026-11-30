import { describe, expect, it } from 'vitest';
import { buildPayLink, parsePayLinkInput, verifyPayLink } from '../shared/pay-link';
import { inspectGaslessUsdcTx } from '../shared/tx-inspect';

describe('Brave Pay Links', () => {
  const origin = 'https://sui-usdc-worker.brandon-arbuthnot.workers.dev';

  it('builds a shareable /pay URL', () => {
    const url = buildPayLink({ to: '0x2', amount: '1.50', memo: 'Coffee', network: 'mainnet' }, origin);
    expect(url).toContain('/pay?');
    expect(url).toContain('to=0x2');
    expect(url).toContain('amount=1.50');
    expect(url).toContain('memo=Coffee');
  });

  it('does not invent a digest until the payer is known', () => {
    const verified = verifyPayLink(parsePayLinkInput({ to: '0x2', amount: '1.50', memo: 'Coffee' }), { origin });
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.digest).toBeUndefined();
  });

  it('matches sui_inspect_gasless_usdc_tx when from is present', () => {
    const params = parsePayLinkInput({ to: '0x2', amount: '1.50', memo: 'Coffee', from: '0x1' });
    const verified = verifyPayLink(params, { origin, recipientAddress: '0x2' });
    const inspected = inspectGaslessUsdcTx({ sender: '0x1', recipient: '0x2', amount: '1.50' });
    expect(verified.ok).toBe(true);
    expect(inspected.ok).toBe(true);
    if (!verified.ok || !inspected.ok) return;
    expect(verified.digest).toBe(inspected.preview.digest);
  });

  it('rejects spoofed names and oversized memos', () => {
    const spoof = verifyPayLink(parsePayLinkInput({ to: 'foo..eth', amount: '1.00' }), { origin });
    expect(spoof.ok).toBe(false);
    if (spoof.ok) return;
    expect(spoof.code).toBe('NAME_REJECTED');
    expect(() => parsePayLinkInput({ to: '0x2', amount: '1.00', memo: 'x'.repeat(201) })).toThrow(/200/);
  });
});
