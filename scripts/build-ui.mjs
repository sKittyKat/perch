// Bundles the pages in src/ui into ui-dist/ (used by the Windows app) and copies the phone
// page into the Android project's assets.

import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync, existsSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'src', 'ui');
const out = join(root, 'ui-dist');

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'fonts'), { recursive: true });

await build({
  entryPoints: ['home', 'session', 'host', 'indicator', 'mobile'].map((name) => join(src, name + '.js')),
  outdir: out,
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['chrome120'],
  define: { global: 'globalThis' },
  // mqtt's default browser file is a script that sets a global; the module build can be bundled.
  alias: { mqtt: join(root, 'node_modules', 'mqtt', 'dist', 'mqtt.esm.js') },
  logLevel: 'warning',
  legalComments: 'none',
});

for (const file of ['home.html', 'session.html', 'host.html', 'indicator.html', 'mobile.html', 'app.css', 'mark.svg']) {
  copyFileSync(join(src, file), join(out, file));
}
copyFileSync(
  join(root, 'node_modules', '@fontsource-variable', 'lexend', 'files', 'lexend-latin-wght-normal.woff2'),
  join(out, 'fonts', 'lexend.woff2')
);

// The Android app ships the phone page as local assets.
const androidAssets = join(root, 'android', 'app', 'src', 'main', 'assets', 'www');
if (existsSync(join(root, 'android'))) {
  rmSync(androidAssets, { recursive: true, force: true });
  mkdirSync(join(androidAssets, 'fonts'), { recursive: true });
  for (const file of ['mobile.html', 'mobile.js', 'app.css', 'mark.svg']) copyFileSync(join(out, file), join(androidAssets, file));
  cpSync(join(out, 'fonts'), join(androidAssets, 'fonts'), { recursive: true });
}

console.log('ui built -> ui-dist/');
