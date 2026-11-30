import { describe, expect, it } from 'vitest';
import { USDC_TYPES } from '../shared/config';
import {
  FALLBACK_QUOTE_RATES,
  MONTH_MS,
  buildGasTankAllowanceTx,
  createGasIkaTank,
  creditTopUp,
  debitTank,
  defaultSplit,
  inspectMoveCalls,
  isTankSpender,
  linkAliasToTank,
  needsTopUp,
  quoteUsdcTopUp,
  quoteUsdcTopUpWithVenues,
  remainingMonthlyBudget,
  rolloverMonth,
  splitBudget,
} from '../shared/gas-tank';

const OWNER = '0x' + 'ab'.repeat(32);
const ALIAS = '0x' + 'cd'.repeat(32);
const AGENT = 'agent-cap-1';

function tank(overrides?: Partial<Parameters<typeof createGasIkaTank>[0]>) {
  return createGasIkaTank({
    ownerSuiAddress: OWNER,
    monthlyBudgetUsdcUnits: 100_000_000n, // 100 USDC
    ...overrides,
  }, 1_000);
}

describe('Gas & IKA Tank policy', () => {
  it('defaults to a 70% IKA / 30% SUI split of the monthly USDC budget', () => {
    expect(defaultSplit()).toEqual({ suiBps: 3000, ikaBps: 7000 });
    expect(splitBudget(100_000_000n, 3000, 7000)).toEqual({
      suiShare: 30_000_000n,
      ikaShare: 70_000_000n,
    });
    expect(() => defaultSplit(4000, 4000)).toThrow(/10000/);
  });

  it('quotes SUI + IKA from a USDC top-up with the fallback mid-market, and uses a venue when one answers', async () => {
    const quote = quoteUsdcTopUp(100_000_000n, { suiBps: 3000, ikaBps: 7000 });
    expect(quote.venue).toBe('fallback');
    expect(quote.suiOutMist).toBe(((30_000_000n * FALLBACK_QUOTE_RATES.suiMistPerUsdc) / 1_000_000n).toString());
    expect(quote.ikaOutUnits).toBe(((70_000_000n * FALLBACK_QUOTE_RATES.ikaUnitsPerUsdc) / 1_000_000n).toString());
    expect(quote.legs).toHaveLength(2);

    const venueQuote = await quoteUsdcTopUpWithVenues(10_000_000n, { suiBps: 3000, ikaBps: 7000 }, {
      venues: [async (_usdc, asset) => ({ amountOut: asset === 'SUI' ? 9n : 11n, venue: 'cetus', feeBps: 30 })],
    });
    expect(venueQuote.venue).toBe('cetus');
    expect(venueQuote.suiOutMist).toBe('9');
    expect(venueQuote.ikaOutUnits).toBe('11');

    const fallback = await quoteUsdcTopUpWithVenues(10_000_000n, { suiBps: 3000, ikaBps: 7000 }, {
      venues: [async () => { throw new Error('timeout'); }],
    });
    expect(fallback.venue).toBe('fallback');
  });

  it('builds a revocable sui::allowance PTB for the monthly USDC cap', () => {
    const calls = inspectMoveCalls(buildGasTankAllowanceTx({
      network: 'mainnet',
      spender: ALIAS,
      monthlyBudgetUsdcUnits: 50_000_000n,
      nowMs: 1_000,
    }));
    expect(calls[0]?.target.endsWith('::allowance::new')).toBe(true);
    expect(calls[0]?.typeArguments[0]).toContain(USDC_TYPES.mainnet);
  });

  it('checks and debits owner plus per-alias / per-agent quotas', () => {
    let current = tank();
    current = creditTopUp(current, quoteUsdcTopUp(100_000_000n, { suiBps: current.suiBps, ikaBps: current.ikaBps }), 1_000);
    expect(isTankSpender(current, OWNER)).toBe(true);
    expect(isTankSpender(current, ALIAS)).toBe(false);

    current = linkAliasToTank(current, { kind: 'sui', id: ALIAS, spendCapUsdcUnits: '2' }, 1_000);
    current = linkAliasToTank(current, { kind: 'agent', id: AGENT, spendCapUsdcUnits: '5000000' }, 1_000);
    expect(isTankSpender(current, ALIAS)).toBe(true);

    const afterOwner = debitTank(current, { spender: OWNER, kind: 'sui-gas', amount: 1_000_000n, usdcCostUnits: 1n }, 1_000);
    expect(BigInt(afterOwner.suiBalanceMist)).toBe(BigInt(current.suiBalanceMist) - 1_000_000n);

    expect(() => debitTank(current, { spender: ALIAS, kind: 'sui-gas', amount: 1_000n, usdcCostUnits: 3n }, 1_000))
      .toThrow(/spend cap/i);

    const afterAgent = debitTank(current, { spender: AGENT, kind: 'ika-presign', amount: 10n, usdcCostUnits: 1_000n }, 1_000);
    expect(afterAgent.presignsAvailable).toBe(current.presignsAvailable - 1);
    expect(afterAgent.aliases.find((a) => a.id === AGENT)?.spentUsdcUnits).toBe('1000');
  });

  it('rejects spenders that are not linked and rolls the monthly window', () => {
    let current = tank();
    current = creditTopUp(current, quoteUsdcTopUp(1_000_000n, { suiBps: 3000, ikaBps: 7000 }), 1_000);
    expect(() => debitTank(current, { spender: ALIAS, kind: 'sui-gas', amount: 1n, usdcCostUnits: 1n })).toThrow(/linked/i);

    current = debitTank(current, { spender: OWNER, kind: 'sui-gas', amount: 1n, usdcCostUnits: 50_000_000n }, 1_000);
    expect(remainingMonthlyBudget(current)).toBe(50_000_000n);
    const rolled = rolloverMonth(current, 1_000 + MONTH_MS);
    expect(rolled.spentThisMonthUsdcUnits).toBe('0');
    expect(remainingMonthlyBudget(rolled)).toBe(100_000_000n);
    expect(needsTopUp(tank())).toBe(true);
  });
});
