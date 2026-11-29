import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const root = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root,
  resolve: {
    alias: { '@worker': resolve(root, 'src') },
  },
  test: {
    root,
    environment: 'node',
    include: ['test/**/*.test.ts'],
  },
});
