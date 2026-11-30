import { getSuiGrpcClient } from './sui-clients';
import type { SuiNetwork } from './config';

export async function executeSignedTransaction(opts: {
  network: SuiNetwork;
  transaction: Uint8Array;
  signatures: string[];
}): Promise<{ digest: string }> {
  const client = getSuiGrpcClient(opts.network);
  const result = await client.executeTransaction({
    transaction: opts.transaction,
    signatures: opts.signatures,
  });
  const tx = result.Transaction ?? result.FailedTransaction;
  const digest = tx?.digest;
  if (result.$kind === 'FailedTransaction' || !digest) {
    throw new Error('The signed transaction was not accepted by the Sui network.');
  }
  return { digest };
}
