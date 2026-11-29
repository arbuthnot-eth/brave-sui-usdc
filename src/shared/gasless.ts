/**
 * Protocol-level gasless Circle USDC transfers on Sui.
 *
 * Happy path (mainnet, documented May 2026): a PTB of allowlisted
 * `0x2::balance::send_funds` on the canonical USDC type, with an empty
 * gasPayment and gasPrice/gasBudget of 0. No SUI is required.
 *
 * `tx.balance({ type, balance })` is the @mysten/sui 3.x helper. We also
 * support 2.16+ by constructing the same Move call when that helper exists,
 * and falling back to a documented coin-split transfer when it does not
 * (then the optional sponsor hook can attach gas).
 */
import { Transaction } from '@mysten/sui/transactions';
import { MIN_USDC_BASE_UNITS, usdcType, type SuiNetwork } from './config';
import { UsdcValidationError } from './usdc';

export interface GaslessTransferInput {
  network: SuiNetwork;
  sender: string;
  recipient: string;
  amount: bigint;
}

export interface BuiltTransfer {
  transaction: Transaction;
  gasless: boolean;
  target: string;
  coinType: string;
}

type BalanceHelperTx = Transaction & {
  balance?: (input: { type: string; balance: bigint }) => unknown;
  object?: (id: string) => unknown;
};

export function supportsProtocolGasless(network: SuiNetwork): boolean {
  // Official allowlist is documented for mainnet stablecoins only.
  return network === 'mainnet';
}

export function txHasBalanceHelper(tx: Transaction = new Transaction()): boolean {
  return typeof (tx as BalanceHelperTx).balance === 'function';
}

export function buildUsdcTransfer(input: GaslessTransferInput): BuiltTransfer {
  if (input.amount < MIN_USDC_BASE_UNITS) {
    throw new UsdcValidationError('The minimum send is 0.01 USDC.');
  }
  const coinType = usdcType(input.network);
  const tx = new Transaction();
  tx.setSender(input.sender);

  const canGasless = supportsProtocolGasless(input.network) && txHasBalanceHelper(tx);
  if (canGasless) {
    const helperTx = tx as BalanceHelperTx;
    tx.moveCall({
      target: '0x2::balance::send_funds',
      typeArguments: [coinType],
      arguments: [
        helperTx.balance!({ type: coinType, balance: input.amount }) as never,
        tx.pure.address(input.recipient),
      ],
    });
    // Protocol-level gasless: empty gas payment, zero price and budget.
    tx.setGasPayment([]);
    tx.setGasPrice(0);
    tx.setGasBudget(0);
    return { transaction: tx, gasless: true, target: '0x2::balance::send_funds', coinType };
  }

  // Fallback PTB: split the user's USDC coin and transfer. A sponsor (or the
  // user, if they hold SUI) must attach gas before execution.
  const [coin] = tx.splitCoins(
    tx.object('0x0') as never, // replaced by the caller once coin objects are known
    [tx.pure.u64(input.amount)],
  );
  tx.transferObjects([coin], tx.pure.address(input.recipient));
  return { transaction: tx, gasless: false, target: 'splitCoins+transferObjects', coinType };
}

/**
 * Build a gasless send_funds PTB when the SDK helper is present; otherwise
 * build a coin-object PTB from known USDC coin object IDs.
 */
export function buildUsdcTransferFromCoins(input: GaslessTransferInput & { coinIds: string[] }): BuiltTransfer {
  if (txHasBalanceHelper() && supportsProtocolGasless(input.network)) {
    return buildUsdcTransfer(input);
  }
  if (input.amount < MIN_USDC_BASE_UNITS) {
    throw new UsdcValidationError('The minimum send is 0.01 USDC.');
  }
  if (input.coinIds.length === 0) {
    throw new UsdcValidationError('No USDC coins found on this account.');
  }
  const coinType = usdcType(input.network);
  const tx = new Transaction();
  tx.setSender(input.sender);
  const primary = tx.object(input.coinIds[0]);
  if (input.coinIds.length > 1) {
    tx.mergeCoins(primary, input.coinIds.slice(1).map((id) => tx.object(id)));
  }
  const [coin] = tx.splitCoins(primary, [tx.pure.u64(input.amount)]);
  tx.transferObjects([coin], tx.pure.address(input.recipient));
  return { transaction: tx, gasless: false, target: 'splitCoins+transferObjects', coinType };
}
