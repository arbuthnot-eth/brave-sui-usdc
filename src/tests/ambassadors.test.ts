import { describe, expect, it } from 'vitest';
import {
  AmbassadorPayoutError,
  auditReceiptBytes,
  buildAmbassadorUsdcPayoutPlan,
  inferAmbassadorChains,
  parseGithubPullRequest,
} from '../shared/ambassadors';
import { MIN_USDC_BASE_UNITS } from '../shared/config';

const sui = '0x' + '69'.repeat(32);

describe('ambassador bounty payout plans', () => {
  it('parses GitHub PR URLs for brave-core and arbuthnot-eth repos', () => {
    expect(parseGithubPullRequest('https://github.com/brave/brave-core/pull/12345')).toEqual({
      owner: 'brave',
      repo: 'brave-core',
      number: 12345,
      url: 'https://github.com/brave/brave-core/pull/12345',
    });
    expect(parseGithubPullRequest('https://github.com/arbuthnot-eth/brave-sui-usdc/pull/7')).toMatchObject({
      owner: 'arbuthnot-eth',
      repo: 'brave-sui-usdc',
      number: 7,
    });
    expect(parseGithubPullRequest('https://example.com/pull/1')).toBeNull();
  });

  it('builds an unsigned zero-fee payout plan and a Walrus-ready audit receipt', async () => {
    const plan = await buildAmbassadorUsdcPayoutPlan({
      ambassador: {
        handle: '@Ada',
        ensOrSuiAlias: 'ada.eth',
        resolvedSuiAddress: sui,
        githubUsername: 'ada-wallet',
      },
      amountUsdcUnits: '50000',
      bountyId: 'bty_demo',
      prUrl: 'https://github.com/brave/brave-core/pull/99',
      now: 1_700_000_000_000,
    });
    expect(plan.autoSign).toBe(false);
    expect(plan.gasless).toBe(true);
    expect(plan.method).toBe('0x2::balance::send_funds');
    expect(plan.resolvedSuiAddress).toBe(sui);
    expect(plan.ambassadorHandle).toBe('ada');
    expect(plan.auditReceipt.llc).toBe('Ohio LLC');
    expect(plan.auditReceipt.prUrl).toBe('https://github.com/brave/brave-core/pull/99');
    expect(plan.auditReceipt.recordUse).toContain('1099-NEC');
    expect(plan.auditReceipt.autoSign).toBe(false);
    expect(plan.walrusPublishHint).toBe('PUT /api/walrus/publish');
    expect(auditReceiptBytes(plan.auditReceipt).byteLength).toBeGreaterThan(20);
  });

  it('resolves a .eth / .sui alias through the provided lookup and rejects sub-minimum amounts', async () => {
    const plan = await buildAmbassadorUsdcPayoutPlan({
      ambassador: { handle: 'sol', ensOrSuiAlias: 'sol.sui', githubUsername: 'sol' },
      amountUsdcUnits: '0.25',
      bountyId: 'bty_2',
      prUrl: 'https://github.com/arbuthnot-eth/passki/pull/3',
      resolveSuiAddress: async (alias) => alias === 'sol.sui' ? sui : null,
    });
    expect(plan.resolvedSuiAddress).toBe(sui);
    expect(BigInt(plan.amountUsdcUnits)).toBeGreaterThanOrEqual(MIN_USDC_BASE_UNITS);

    await expect(buildAmbassadorUsdcPayoutPlan({
      ambassador: { handle: 'ada', ensOrSuiAlias: sui, githubUsername: 'ada' },
      amountUsdcUnits: 100n,
      bountyId: 'bty_tiny',
      prUrl: 'https://github.com/brave/brave-core/pull/1',
    })).rejects.toBeInstanceOf(AmbassadorPayoutError);

    await expect(buildAmbassadorUsdcPayoutPlan({
      ambassador: { handle: 'ghost', ensOrSuiAlias: 'ghost.eth', githubUsername: 'ghost' },
      amountUsdcUnits: MIN_USDC_BASE_UNITS,
      bountyId: 'bty_unresolved',
      prUrl: 'https://github.com/brave/brave-core/pull/1',
    })).rejects.toMatchObject({ reason: 'recipient' });
  });

  it('infers cross-chain coverage from resolved aliases', () => {
    expect(inferAmbassadorChains({
      ensOrSuiAlias: 'ada.eth',
      resolvedSuiAddress: sui,
      primarySolanaAddress: 'SoL11111111111111111111111111111111111111112',
      evmAddress: '0x' + 'aa'.repeat(20),
    })).toEqual(['sui', 'solana', 'evm']);
  });
});
