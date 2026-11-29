import { describe, expect, it } from 'vitest';
import {
  WALRUS_ENDPOINTS,
  parseWalrusPutResponse,
  walrusAggregator,
  walrusEpochs,
  walrusPublisher,
} from '../shared/walrus';

describe('Walrus helpers', () => {
  it('parses newly created and already-certified publisher responses', () => {
    const created = parseWalrusPutResponse({
      newlyCreated: { blobObject: { blobId: 'b1', id: '0xobj' } },
    });
    expect(created).toMatchObject({ blobId: 'b1', objectId: '0xobj' });
    const certified = parseWalrusPutResponse({ alreadyCertified: { blobId: 'b2' } });
    expect(certified.blobId).toBe('b2');
    expect(certified.alreadyCertified).toBe(true);
    expect(() => parseWalrusPutResponse({})).toThrow(/no blob ID/);
  });

  it('uses official testnet publisher/aggregator and no public mainnet publisher', () => {
    expect(walrusPublisher('testnet')).toBe(WALRUS_ENDPOINTS.testnet.publisher);
    expect(walrusAggregator('mainnet')).toBe(WALRUS_ENDPOINTS.mainnet.aggregator);
    expect(walrusPublisher('mainnet')).toBeUndefined();
    expect(walrusEpochs('testnet')).toBe(5);
    expect(walrusEpochs('mainnet')).toBe(3);
  });
});
