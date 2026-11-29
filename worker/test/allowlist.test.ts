import { describe, expect, it } from 'vitest';
import { Transaction } from '@mysten/sui/transactions';
import {
  DEFAULT_GAS_BUDGET_CAP_MIST,
  SponsorValidationError,
  USDC_TYPES,
  commandsFromTransactionData,
  gasBudgetFromTransactionData,
  usesGasCoin,
  validateSponsoredTransaction,
} from '../src/allowlist';

const sender = '0x' + '1'.repeat(64);
const recipient = '0x' + '2'.repeat(64);
const usdc = USDC_TYPES.mainnet;

function dataOf(tx: Transaction): unknown {
  return tx.getData();
}

describe('sponsored PTB allowlist', () => {
  it('accepts a gasless-style send_funds call for canonical USDC', () => {
    const tx = new Transaction();
    tx.setSender(sender);
    tx.moveCall({
      target: '0x2::balance::send_funds',
      typeArguments: [usdc],
      arguments: [
        tx.balance({ type: usdc, balance: 10_000n }) as never,
        tx.pure.address(recipient),
      ],
    });
    const data = dataOf(tx);
    expect(() =>
      validateSponsoredTransaction({
        commands: commandsFromTransactionData(data),
        gasBudget: gasBudgetFromTransactionData(data),
        mode: 'usdc',
        network: 'mainnet',
      }),
    ).not.toThrow();
  });

  it('accepts split + transfer of a USDC coin object', () => {
    const tx = new Transaction();
    tx.setSender(sender);
    const [coin] = tx.splitCoins(tx.object('0xabc'), [tx.pure.u64(10_000n)]);
    tx.transferObjects([coin], tx.pure.address(recipient));
    expect(() =>
      validateSponsoredTransaction({
        commands: commandsFromTransactionData(dataOf(tx)),
        mode: 'usdc',
        network: 'mainnet',
      }),
    ).not.toThrow();
  });

  it('rejects a move call that is not on the allowlist', () => {
    const tx = new Transaction();
    tx.setSender(sender);
    tx.moveCall({ target: '0x2::sui::transfer', arguments: [] });
    expect(() =>
      validateSponsoredTransaction({
        commands: commandsFromTransactionData(dataOf(tx)),
        mode: 'usdc',
      }),
    ).toThrow(SponsorValidationError);
  });

  it('rejects send_funds with a non-USDC type argument', () => {
    const tx = new Transaction();
    tx.setSender(sender);
    tx.moveCall({
      target: '0x2::balance::send_funds',
      typeArguments: ['0x2::sui::SUI'],
      arguments: [tx.pure.address(recipient)],
    });
    expect(() =>
      validateSponsoredTransaction({
        commands: commandsFromTransactionData(dataOf(tx)),
        mode: 'usdc',
        network: 'mainnet',
      }),
    ).toThrow(/canonical Circle USDC/);
  });

  it('rejects tx.gas as a command input', () => {
    const tx = new Transaction();
    tx.setSender(sender);
    const [coin] = tx.splitCoins(tx.gas, [tx.pure.u64(1n)]);
    tx.transferObjects([coin], tx.pure.address(recipient));
    const data = dataOf(tx);
    expect(usesGasCoin(commandsFromTransactionData(data))).toBe(true);
    expect(() =>
      validateSponsoredTransaction({
        commands: commandsFromTransactionData(data),
        mode: 'usdc',
      }),
    ).toThrow(/tx\.gas/);
  });

  it('rejects a gas budget above the hard cap', () => {
    expect(() =>
      validateSponsoredTransaction({
        commands: [{ $kind: 'TransferObjects', TransferObjects: { objects: [], address: recipient } }],
        gasBudget: DEFAULT_GAS_BUDGET_CAP_MIST + 1n,
      }),
    ).toThrow(/exceeds the sponsor cap/);
  });

  it('rejects Ika DKG move calls in USDC mode and allows them in DKG mode', () => {
    const ikaPkg = '0xdd24c62739923fbf582f49ef190b4a007f981ca6eb209ca94f3a8eaf7c611317';
    const commands = [
      {
        $kind: 'MoveCall',
        MoveCall: {
          target: `${ikaPkg}::coordinator_inner::request_dwallet_dkg`,
          typeArguments: [],
          arguments: [],
        },
      },
    ];
    expect(() => validateSponsoredTransaction({ commands, mode: 'usdc' })).toThrow(/not on the sponsor allowlist/);
    expect(() => validateSponsoredTransaction({ commands, mode: 'dkg' })).not.toThrow();
  });

  it('rejects Publish and empty transactions', () => {
    expect(() =>
      validateSponsoredTransaction({ commands: [{ $kind: 'Publish', Publish: {} }] }),
    ).toThrow(/not allowed/);
    expect(() => validateSponsoredTransaction({ commands: [] })).toThrow(/no commands/);
  });
});
