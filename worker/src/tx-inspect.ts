import { inspectGaslessUsdcTx, type InspectRequest, type InspectResult } from '../../src/shared/tx-inspect';

export class TxInspectHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: InspectResult,
  ) {
    super(message);
    this.name = 'TxInspectHttpError';
  }
}

export function handleTxInspect(body: unknown): InspectResult {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new TxInspectHttpError('Request body must be a JSON object.', 400, {
      ok: false,
      error: 'Request body must be a JSON object.',
      code: 'INVALID_ARGUMENT',
    });
  }
  const result = inspectGaslessUsdcTx(body as InspectRequest);
  if (!result.ok) {
    throw new TxInspectHttpError(result.error, 400, result);
  }
  return result;
}
