import { build } from 'vite';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));

const entries = [
  { name: 'background', input: resolve(root, 'src/background/index.ts'), format: 'es' },
  { name: 'content', input: resolve(root, 'src/content/index.ts'), format: 'iife' },
  { name: 'inpage', input: resolve(root, 'src/inpage/index.ts'), format: 'iife' },
];

for (const entry of entries) {
  await build({
    configFile: false,
    root,
    publicDir: false,
    resolve: { alias: { '@': resolve(root, 'src') } },
    build: {
      outDir: resolve(root, 'dist'),
      emptyOutDir: false,
      sourcemap: true,
      target: 'es2022',
      lib: false,
      rollupOptions: {
        input: entry.input,
        output: {
          entryFileNames: `${entry.name}.js`,
          format: entry.format,
          name: entry.format === 'iife' ? `BraveSuiUsdc_${entry.name}` : undefined,
          inlineDynamicImports: true,
        },
      },
    },
  });
  console.log(`Built ${entry.name}.js`);
}
