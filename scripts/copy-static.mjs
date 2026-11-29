import { cp, mkdir, readFile, writeFile, readdir, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(new URL('.', import.meta.url)));
const dist = join(root, 'dist');
const pagesSrc = join(dist, 'src', 'pages');

await mkdir(join(dist, 'icons'), { recursive: true });
await cp(join(root, 'public', 'icons'), join(dist, 'icons'), { recursive: true });

async function exists(p) {
  try { await stat(p); return true; } catch { return false; }
}

if (await exists(pagesSrc)) {
  await mkdir(join(dist, 'pages'), { recursive: true });
  for (const name of await readdir(pagesSrc)) {
    if (!name.endsWith('.html')) continue;
    let html = await readFile(join(pagesSrc, name), 'utf8');
    // Vite emits HTML at dist/src/pages/*.html with ../../assets/...
    // After moving to dist/pages/*.html the correct relative path is ../assets/...
    html = html.replaceAll('../../assets/', '../assets/');
    if (html.includes('..../assets/') || html.includes('src="/assets/')) {
      throw new Error(`Asset path rewrite failed for ${name}`);
    }
    await writeFile(join(dist, 'pages', name), html);
  }
  await rm(join(dist, 'src'), { recursive: true, force: true });
}

const manifestSrc = await readFile(join(root, 'src/manifest.json'), 'utf8');
const manifest = JSON.parse(manifestSrc);
const bridgeUrl = process.env.VITE_WAAP_BRIDGE_URL;
if (bridgeUrl && bridgeUrl !== 'off') {
  try {
    const origin = new URL(bridgeUrl).origin;
    const match = `${origin}/*`;
    manifest.externally_connectable ??= { matches: [] };
    manifest.externally_connectable.matches ??= [];
    if (!manifest.externally_connectable.matches.includes(match)) {
      manifest.externally_connectable.matches.push(match);
    }
    if (!manifest.host_permissions.includes(match)) {
      manifest.host_permissions.push(match);
    }
  } catch (error) {
    console.warn('Could not add VITE_WAAP_BRIDGE_URL to externally_connectable:', error);
  }
}
await writeFile(join(dist, 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log('Copied icons, pages, and manifest into dist/');
