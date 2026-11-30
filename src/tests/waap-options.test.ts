import { describe, expect, it } from 'vitest';
import { officialWaapInitOptions, WAAP_ALLOWED_SOCIALS, WAAP_AUTH_METHODS } from '../shared/waap-options';

describe('official WaaP init options', () => {
  it('matches the @human.tech/waap-sdk 2.x API (environment, no github, no useStaging)', () => {
    const opts = officialWaapInitOptions();
    expect(opts.environment === 'production' || opts.environment === 'staging').toBe(true);
    expect(opts).not.toHaveProperty('useStaging');
    expect(opts.deferIframe).toBe(true);
    expect(opts.project.name).toBe('Brave Sui USDC');
    expect(opts.config.authenticationMethods).toEqual(['email', 'phone', 'social']);
    expect(opts.config.allowedSocials).toEqual([...WAAP_ALLOWED_SOCIALS]);
    expect(opts.config.allowedSocials).toContain('github');
    expect(opts.config.allowedSocials).not.toContain('linkedin');
    expect(opts.config.allowedSocials).not.toContain('apple');
    expect(opts.config.allowedSocials).not.toContain('coinbase');
    expect(opts.config.authenticationMethods).not.toContain('wallet');
    expect(WAAP_AUTH_METHODS).toEqual(['email', 'phone', 'social']);
  });
});
