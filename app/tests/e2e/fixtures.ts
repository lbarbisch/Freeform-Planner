/** Playwright fixtures for the desktop app: every test launches Electron with an empty data
 * folder of its own (FFP_DATA_DIR) and test mode on (FFP_TEST=1: native dialogs are answered
 * from a queue the test fills, see queueDialog). */
import { _electron as electron, test as base, type ElectronApplication, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export { expect } from '@playwright/test';

export const appDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const VIEWPORT = { width: 1400, height: 850 };

export type DialogAnswer = { type: 'open'; paths: string[] | null } | { type: 'save'; path: string | null } | { type: 'message'; response: number };

/** Linux CI machines have no GPU, and Chromium no longer falls back to software WebGL
 * (SwiftShader) on its own: without these the 3D views cannot create their renderer. Windows
 * falls back to WARP by itself. */
const GPU_SWITCHES = process.platform === 'linux' ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] : [];

export async function launchApp(dataDir: string, extraArgs: string[] = []): Promise<ElectronApplication> {
  const args = [...GPU_SWITCHES, ...extraArgs];
  mkdirSync(dataDir, { recursive: true });
  const executablePath = process.env.FFP_E2E_EXECUTABLE;
  const env = { ...process.env, FFP_DATA_DIR: dataDir, FFP_TEST: '1' } as Record<string, string>;
  delete env.ELECTRON_RUN_AS_NODE;
  return executablePath ? electron.launch({ executablePath, args, env }) : electron.launch({ args: ['.', ...args], cwd: appDir, env });
}

/** The first window, sized like the old browser viewport (screenshots depend on it). */
export async function firstWindow(app: ElectronApplication): Promise<Page> {
  const page = await app.firstWindow();
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setContentSize(size.width, size.height), VIEWPORT);
  return page;
}

/** Ends the app (`crash`: kills it, like a crash or power loss) and waits until the process is
 * gone, so a new start gets the single-instance lock. */
export async function stopApp(app: ElectronApplication, opts: { crash?: boolean } = {}): Promise<void> {
  const proc = app.process();
  const exited = proc.exitCode !== null ? Promise.resolve() : new Promise<void>((resolve) => proc.once('exit', () => resolve()));
  if (opts.crash) {
    // the whole process tree: on Windows the launched process is not the only one
    if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    else {
      try {
        process.kill(-proc.pid!, 'SIGKILL');
      } catch {
        proc.kill('SIGKILL');
      }
    }
  } else await app.close().catch(() => undefined);
  await exited;
}

export async function queueDialog(app: ElectronApplication, answer: DialogAnswer): Promise<void> {
  await app.evaluate((_e, a) => {
    (globalThis as unknown as { __ffpTest: { dialogs: unknown[] } }).__ffpTest.dialogs.push(a);
  }, answer);
}

/** Dialogs the app showed so far (type and message/title). */
export async function shownDialogs(app: ElectronApplication): Promise<{ type: string; title?: string; message?: string }[]> {
  return app.evaluate(() => (globalThis as unknown as { __ffpTest: { shown: { type: string; title?: string; message?: string }[] } }).__ffpTest.shown);
}

export const test = base.extend<{ dataDir: string; app: ElectronApplication; page: Page; relaunch: () => Promise<{ app: ElectronApplication; page: Page }> }>({
  dataDir: async ({}, use, testInfo) => {
    await use(testInfo.outputPath('data'));
  },
  app: async ({ dataDir }, use) => {
    const app = await launchApp(dataDir);
    await use(app);
    await app.close().catch(() => undefined);
  },
  page: async ({ app }, use) => {
    await use(await firstWindow(app));
  },
  /** Closes the app and starts it again with the same data folder. */
  relaunch: async ({ dataDir }, use) => {
    const started: ElectronApplication[] = [];
    await use(async () => {
      const app = await launchApp(dataDir);
      started.push(app);
      return { app, page: await firstWindow(app) };
    });
    for (const a of started) await a.close().catch(() => undefined);
  },
});
