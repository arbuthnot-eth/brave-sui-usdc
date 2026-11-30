import { evaluateWalletFirewall, type FirewallEvaluation, type FirewallPolicy } from '../../src/shared/walletFirewall';
import { inspectGaslessUsdcTx, type InspectRequest, type InspectResult } from '../../src/shared/tx-inspect';

export class TxInspectHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: InspectResult & InspectShield,
  ) {
    super(message);
    this.name = 'TxInspectHttpError';
  }
}

export type InspectVerdict = 'allow' | 'require-step-up' | 'block';

export type InspectShield = {
  verdict: InspectVerdict;
  riskScore: number;
  humanApprovalRequired: true;
  humanApproval: {
    required: true;
    reason: string;
  };
  firewall: FirewallEvaluation;
};

export type InspectResponse = InspectResult & InspectShield;

type InspectBody = InspectRequest & {
  firewallPolicy?: Partial<{
    perTxCapBaseUnits: string | number | bigint;
    dailyCapBaseUnits: string | number | bigint;
    dailySpentBaseUnits: string | number | bigint;
    firstTimeRecipient: boolean;
    trustedRecipients: string[];
  }>;
};

function asBigInt(value: string | number | bigint | undefined, fallback: bigint): bigint {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0 || !Number.isInteger(value)) return fallback;
    return BigInt(value);
  }
  const t = String(value).trim();
  if (!/^\d+$/.test(t)) return fallback;
  return BigInt(t);
}

function policyFromBody(body: InspectBody): FirewallPolicy {
  const input = body.firewallPolicy ?? {};
  return {
    perTxCapBaseUnits: asBigInt(input.perTxCapBaseUnits, 50_000_000n),
    dailyCapBaseUnits: asBigInt(input.dailyCapBaseUnits, 200_000_000n),
    dailySpentBaseUnits: asBigInt(input.dailySpentBaseUnits, 0n),
    firstTimeRecipient: input.firstTimeRecipient !== false,
    trustedRecipients: Array.isArray(input.trustedRecipients) ? input.trustedRecipients.map(String) : [],
  };
}

function parseAmountBaseUnits(body: InspectBody, result: InspectResult): bigint {
  if (result.ok) return BigInt(result.preview.amountBaseUnits);
  if (body.amountBaseUnits !== undefined && body.amountBaseUnits !== '') {
    return asBigInt(body.amountBaseUnits, 0n);
  }
  const amount = typeof body.amount === 'string' ? body.amount.trim() : '';
  if (/^\d+(\.\d{1,6})?$/.test(amount)) {
    const [w, f = ''] = amount.split('.');
    return BigInt(w || '0') * 1_000_000n + BigInt(f.padEnd(6, '0') || '0');
  }
  return 0n;
}

export function riskScoreFor(verdict: InspectVerdict, firewall: FirewallEvaluation, inspectCode?: string): number {
  if (inspectCode === 'INVALID_TARGET') return 99;
  if (inspectCode === 'ADDRESS_POISONING' || firewall.labels.includes('Address-poisoning lookalike')) return 92;
  if (inspectCode === 'NAME_REJECTED') return 90;
  if (firewall.labels.includes('Daily cap exceeded')) return 85;
  if (verdict === 'block') return 78;
  if (firewall.labels.includes('Over per-transaction cap')) return 58;
  if (verdict === 'require-step-up') return 36;
  return 8;
}

export function buildInspectShield(body: InspectBody, result: InspectResult): InspectShield {
  const policy = policyFromBody(body);
  const recipient = result.ok
    ? result.preview.recipient
    : (body.recipientAddress ?? (typeof body.recipient === 'string' ? body.recipient : ''));
  const target = result.ok ? result.preview.target : body.target;
  const firewall = evaluateWalletFirewall({
    amountBaseUnits: parseAmountBaseUnits(body, result),
    target,
    recipient,
    policy,
  });
  const inspectBlocked = !result.ok;
  const verdict: InspectVerdict = inspectBlocked ? 'block' : firewall.decision;
  const code = result.ok ? undefined : result.code;
  return {
    verdict,
    riskScore: riskScoreFor(verdict, firewall, code),
    humanApprovalRequired: true,
    humanApproval: {
      required: true,
      reason: 'USDC transfers are never auto-signed. A human must approve the confirmation sheet.',
    },
    firewall,
  };
}

export function handleTxInspect(body: unknown): InspectResponse {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    const failed: InspectResult = {
      ok: false,
      error: 'Request body must be a JSON object.',
      code: 'INVALID_ARGUMENT',
    };
    throw new TxInspectHttpError('Request body must be a JSON object.', 400, {
      ...failed,
      ...buildInspectShield({ sender: '', recipient: '' }, failed),
    });
  }
  const request = body as InspectBody;
  const result = inspectGaslessUsdcTx(request);
  const enriched: InspectResponse = { ...result, ...buildInspectShield(request, result) };
  if (!result.ok) {
    throw new TxInspectHttpError(result.error, 400, enriched);
  }
  return enriched;
}
