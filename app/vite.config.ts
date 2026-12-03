import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { readdirSync, readFileSync } from 'node:fs';

// release builds get the version from the git tag (CI sets APP_VERSION=v1.2.3), other builds
// use package.json
const packageVersion = (JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf-8')) as { version: string }).version;
const version = process.env.APP_VERSION?.replace(/^v/, '') || packageVersion;

// every OBJ under public/models, offered in the footprint editor's model picker (restart the dev
// server after adding files)
const modelAssets = (readdirSync(new URL('./public/models', import.meta.url), { recursive: true }) as string[])
  .filter((f) => f.toLowerCase().endsWith('.obj'))
  .map((f) => `models/${f.replace(/\\/g, '/').slice(0, -'.obj'.length)}`);

export default defineConfig({
  // relative base so the build works from any sub path (GitHub Pages, file shares, Tauri)
  base: './',
  plugins: [react()],
  // shown in Help > About
  define: { __APP_VERSION__: JSON.stringify(version), __MODEL_ASSETS__: JSON.stringify(modelAssets) },
  // the lazily loaded Three.js chunk is ~600 kB on its own
  build: { chunkSizeWarningLimit: 700 },
  test: {
    include: ['src/**/*.test.ts', 'tools/**/*.test.ts'],
    environment: 'node',
    coverage: {
      provider: 'v8',
      include: ['src/core/**/*.ts'],
      exclude: ['src/core/**/*.test.ts', 'src/core/testing.ts', 'src/core/index.ts'],
      thresholds: { lines: 90, functions: 90, branches: 80, statements: 90 },
    },
  },
});
