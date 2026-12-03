// Bundles the Electron main process and preload script (electron/) into dist-electron/.
// Usage: node tools/build-electron.ts [--watch]
import { context, build, type BuildOptions } from 'esbuild';
import { readFileSync } from 'node:fs';

const watch = process.argv.includes('--watch');
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8')) as { version: string };

const common: BuildOptions = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['electron'],
  sourcemap: 'linked',
  logLevel: 'info',
  define: { 'process.env.FFP_APP_VERSION': JSON.stringify(process.env.APP_VERSION?.replace(/^v/, '') || pkg.version) },
};

const entries: BuildOptions[] = [
  { ...common, entryPoints: ['electron/main.ts'], outfile: 'dist-electron/main.cjs' },
  // sandboxed preload scripts can only require('electron'): everything else is bundled
  { ...common, entryPoints: ['electron/preload.ts'], outfile: 'dist-electron/preload.cjs', target: 'chrome130' },
];

if (watch) {
  for (const e of entries) await (await context(e)).watch();
} else {
  await Promise.all(entries.map((e) => build(e)));
}
