import { describe, expect, it } from 'vitest';
import { createMemoryRateLimiter } from '../src/sponsor';

describe('sponsor rate limiter', () => {
  it('allows up to the limit and then denies until the window passes', () => {
    const limiter = createMemoryRateLimiter(3, 1_000);
    const t0 = 1_000_000;
    expect(limiter.hit('ip:1', t0)).toBe(true);
    expect(limiter.hit('ip:1', t0 + 1)).toBe(true);
    expect(limiter.hit('ip:1', t0 + 2)).toBe(true);
    expect(limiter.hit('ip:1', t0 + 3)).toBe(false);
    expect(limiter.hit('ip:2', t0 + 3)).toBe(true);
    expect(limiter.hit('ip:1', t0 + 1_001)).toBe(true);
  });
});
