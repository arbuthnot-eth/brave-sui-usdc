import { describe, expect, it } from 'vitest';
import { MIN_USDC_BASE_UNITS, USDC_TYPES } from '../shared/config';
import { SPEND_USDC } from '../shared/strawman';
import {
  DEFAULT_X402_PAY_TO,
  buildX402Challenge,
  buildX402Payment,
  decodeXPayment,
  encodePaymentRequired,
  encodeXPayment,
  verifyX402Payment,
} from '../shared/x402';

const DIGEST = '0x' + 'ab'.repeat(32);
const NONCE = 'nonce-0001-deadbeef';

function requirement() {
  return buildX402Challenge({
    network: 'sui:testnet',
    resource: '/api/x402/resource',
    payTo: DEFAULT_X402_PAY_TO,
    now: 1_700_000_000_000,
  });
}

describe('x402 over zero-fee Sui USDC', () => {
  it('builds a 402 challenge for exact Sui USDC send_funds', () => {
    const challenge = requirement();
    expect(challenge.x402Version).toBe(1);
    const req = challenge.accepts[0];
    expect(req.scheme).toBe('exact');
    expect(req.network).toBe('sui:testnet');
    expect(req.asset).toBe(USDC_TYPES.testnet);
    expect(BigInt(req.maxAmountRequired)).toBeGreaterThanOrEqual(MIN_USDC_BASE_UNITS);
    expect(req.extra.target).toBe('0x2::balance::send_funds');
    expect(req.extra.gasless).toBe(true);
    expect(encodePaymentRequired(challenge).length).toBeGreaterThan(20);
  });

  it('round-trips X-PAYMENT and verifies a signed-proof payment', async () => {
    const challenge = requirement();
    const payload = buildX402Payment({
      network: 'sui:testnet',
      digest: DIGEST,
      amount: MIN_USDC_BASE_UNITS,
      payTo: DEFAULT_X402_PAY_TO,
      nonce: NONCE,
      expiresAt: 1_700_000_000_000 + 60_000,
      agentCapId: 'agent-1',
      proof: 'test-proof',
    });
    const header = encodeXPayment(payload);
    expect(decodeXPayment(header)?.payload.digest).toBe(DIGEST);

    let verifiedProof = false;
    const result = await verifyX402Payment(payload, challenge.accepts[0], {
      now: 1_700_000_000_000,
      agentBudget: { agentCapId: 'agent-1', scopes: SPEND_USDC, remainingCapUnits: 1_000_000n },
      receiptVerifier: async (next) => {
        verifiedProof = next.payload.proof === 'test-proof';
        return verifiedProof;
      },
    });
    expect(verifiedProof).toBe(true);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.debit).toBe(MIN_USDC_BASE_UNITS);
      expect(result.remainingCapUnits).toBe(1_000_000n - MIN_USDC_BASE_UNITS);
    }
  });

  it('rejects replays of the same nonce or digest', async () => {
    const challenge = requirement();
    const payload = buildX402Payment({
      network: 'sui:testnet',
      digest: DIGEST,
      amount: MIN_USDC_BASE_UNITS,
      payTo: DEFAULT_X402_PAY_TO,
      nonce: NONCE,
      expiresAt: 1_700_000_100_000,
    });
    const replayed = await verifyX402Payment(payload, challenge.accepts[0], {
      now: 1_700_000_000_000,
      seenNonces: new Set([NONCE]),
    });
    expect(replayed).toMatchObject({ ok: false, reason: 'replay' });
    const digestReplay = await verifyX402Payment(payload, challenge.accepts[0], {
      now: 1_700_000_000_000,
      seenDigests: new Set([DIGEST]),
    });
    expect(digestReplay).toMatchObject({ ok: false, reason: 'replay' });
  });

  it('rejects payments over the strawman sui::allowance cap', async () => {
    const challenge = requirement();
    const payload = buildX402Payment({
      network: 'sui:testnet',
      digest: DIGEST,
      amount: MIN_USDC_BASE_UNITS,
      payTo: DEFAULT_X402_PAY_TO,
      nonce: NONCE,
      expiresAt: 1_700_000_100_000,
      agentCapId: 'agent-1',
    });
    const result = await verifyX402Payment(payload, challenge.accepts[0], {
      now: 1_700_000_000_000,
      agentBudget: { agentCapId: 'agent-1', scopes: SPEND_USDC, remainingCapUnits: 1_000n },
    });
    expect(result).toMatchObject({ ok: false, reason: 'over-budget' });
  });

  it('rejects expired, undersized, and unverifiable proofs', async () => {
    const challenge = requirement();
    const expired = await verifyX402Payment(
      buildX402Payment({
        network: 'sui:testnet', digest: DIGEST, amount: MIN_USDC_BASE_UNITS,
        payTo: DEFAULT_X402_PAY_TO, nonce: NONCE, expiresAt: 1,
      }),
      challenge.accepts[0],
      { now: 1_700_000_000_000 },
    );
    expect(expired).toMatchObject({ ok: false, reason: 'expired' });

    const tiny = await verifyX402Payment(
      buildX402Payment({
        network: 'sui:testnet', digest: DIGEST, amount: 10n,
        payTo: DEFAULT_X402_PAY_TO, nonce: NONCE, expiresAt: 1_700_000_100_000,
      }),
      challenge.accepts[0],
      { now: 1_700_000_000_000 },
    );
    expect(tiny).toMatchObject({ ok: false, reason: 'amount' });

    const badProof = await verifyX402Payment(
      buildX402Payment({
        network: 'sui:testnet', digest: DIGEST, amount: MIN_USDC_BASE_UNITS,
        payTo: DEFAULT_X402_PAY_TO, nonce: NONCE, expiresAt: 1_700_000_100_000, proof: 'nope',
      }),
      challenge.accepts[0],
      { now: 1_700_000_000_000, receiptVerifier: async () => false },
    );
    expect(badProof).toMatchObject({ ok: false, reason: 'proof' });
  });
});
