/**
 * Official @human.tech/waap-sdk init options. Kept free of the SDK import so
 * unit tests can assert the real API shape without booting the iframe.
 */
import { useWaapStaging } from './config';

/** Official `SocialProvider` union from `@human.tech/waap-sdk` 2.4.2 typings. */
export const WAAP_ALLOWED_SOCIALS = [
  'google',
  'twitter',
  'discord',
  'github',
  'bluesky',
  'telegram',
] as const;

/** Official methods. `wallet` is omitted unless a WalletConnect project ID is set. */
export const WAAP_AUTH_METHODS = ['email', 'phone', 'social'] as const;

export type WaapEnvironment = 'production' | 'staging';

export function waapEnvironment(): WaapEnvironment {
  return useWaapStaging() ? 'staging' : 'production';
}

export function officialWaapInitOptions() {
  return {
    environment: waapEnvironment(),
    deferIframe: true as const,
    project: {
      name: 'Brave Sui USDC',
      entryTitle: 'Sign in to Sui USDC',
    },
    config: {
      authenticationMethods: [...WAAP_AUTH_METHODS],
      allowedSocials: [...WAAP_ALLOWED_SOCIALS],
      styles: { darkMode: true },
      showSecured: true,
    },
  };
}

