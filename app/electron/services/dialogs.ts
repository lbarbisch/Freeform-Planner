/** Native dialogs. End-to-end tests (FFP_TEST=1) answer them from a queue instead, filled from
 * the test through electronApp.evaluate(): no real dialog ever opens there. */
import { dialog, type BrowserWindow, type MessageBoxOptions, type OpenDialogOptions, type SaveDialogOptions } from 'electron';

export type TestDialogAnswer = { type: 'open'; paths: string[] | null } | { type: 'save'; path: string | null } | { type: 'message'; response: number };

interface TestHooks {
  dialogs: TestDialogAnswer[];
  /** every dialog that was shown, for assertions */
  shown: { type: TestDialogAnswer['type']; title?: string; message?: string }[];
}

declare global {
  var __ffpTest: TestHooks | undefined;
}

export const testMode = process.env.FFP_TEST === '1';
if (testMode) globalThis.__ffpTest = { dialogs: [], shown: [] };

function nextAnswer<T extends TestDialogAnswer['type']>(type: T, info: { title?: string; message?: string }): Extract<TestDialogAnswer, { type: T }> | undefined {
  const hooks = globalThis.__ffpTest!;
  hooks.shown.push({ type, ...info });
  const i = hooks.dialogs.findIndex((d) => d.type === type);
  if (i < 0) return undefined;
  return hooks.dialogs.splice(i, 1)[0] as Extract<TestDialogAnswer, { type: T }>;
}

export async function showOpen(win: BrowserWindow | null, opts: OpenDialogOptions): Promise<string[] | null> {
  if (testMode) return nextAnswer('open', { title: opts.title })?.paths ?? null;
  const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
  return r.canceled || !r.filePaths.length ? null : r.filePaths;
}

export async function showSave(win: BrowserWindow | null, opts: SaveDialogOptions): Promise<string | null> {
  if (testMode) return nextAnswer('save', { title: opts.title })?.path ?? null;
  const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
  return r.canceled || !r.filePath ? null : r.filePath;
}

/** Returns the index of the clicked button. Unanswered test dialogs pick the default button. */
export async function showMessage(win: BrowserWindow | null, opts: MessageBoxOptions): Promise<number> {
  if (testMode) return nextAnswer('message', { message: opts.message })?.response ?? opts.defaultId ?? 0;
  const r = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
  return r.response;
}
