// Development: Vite dev server for the renderer, esbuild watching electron/, and Electron
// restarted whenever the main process or preload script changes.
// Usage: node tools/dev.ts
import { spawn, type ChildProcess } from 'node:child_process';
import { watch } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'vite';

const electronBin = createRequire(import.meta.url)('electron') as unknown as string;

const server = await createServer({ server: { host: '127.0.0.1', port: 5173, strictPort: true } });
await server.listen();
const url = `http://127.0.0.1:${server.config.server.port}/`;
console.log(`renderer: ${url}`);

const builder = spawn(process.execPath, ['tools/build-electron.ts', '--watch'], { stdio: 'inherit' });

let electron: ChildProcess | null = null;
let restarting = false;
function start(): void {
  electron = spawn(electronBin, ['.', ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, FFP_DEV_SERVER_URL: url } });
  electron.on('exit', () => {
    if (restarting) return;
    // closing the app ends the dev session
    builder.kill();
    void server.close().then(() => process.exit(0));
  });
}

let timer: NodeJS.Timeout | undefined;
watch('dist-electron', (_e, file) => {
  if (!file?.endsWith('.cjs')) return;
  clearTimeout(timer);
  timer = setTimeout(() => {
    if (!electron) return start();
    restarting = true;
    electron.once('exit', () => {
      restarting = false;
      start();
    });
    electron.kill();
  }, 300);
});
