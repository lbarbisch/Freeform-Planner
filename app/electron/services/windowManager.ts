/** One window per project. Tracks what each window shows, which file paths it may write (only
 * paths that came from a dialog, the recent list, the command line or a drop), and asks before
 * closing a window with unsaved changes. */
import { BrowserWindow, nativeTheme, screen, shell, type Rectangle } from 'electron';
import { randomUUID } from 'node:crypto';
import { basename, resolve } from 'node:path';
import { CH, type InitialDocument, type WindowState } from '../ipc';
import { showMessage, testMode } from './dialogs';

export interface WindowDoc {
  path: string | null;
  dirty: boolean;
  /** untitled, unchanged and without parts: Open replaces it instead of opening a window */
  empty: boolean;
  title: string;
}

export interface ManagedWindow {
  id: number;
  win: BrowserWindow;
  /** names the window's recovery file */
  key: string;
  doc: WindowDoc;
  initial: InitialDocument;
  allowed: Set<string>;
  forceClose: boolean;
}

export interface WindowManagerOptions {
  preload: string;
  /** app://bundle/index.html, or the Vite dev server */
  url: string;
  isDev: boolean;
  loadState(): WindowState | undefined;
  saveState(s: WindowState): void;
  onClosed(w: ManagedWindow): void;
}

const norm = (p: string) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));

function onScreen(b: Rectangle): boolean {
  return screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    return b.x < a.x + a.width - 50 && b.x + b.width > a.x + 50 && b.y >= a.y - 10 && b.y < a.y + a.height - 50;
  });
}

export class WindowManager {
  private windows = new Map<number, ManagedWindow>();
  quitting = false;

  constructor(private o: WindowManagerOptions) {}

  all(): ManagedWindow[] {
    return [...this.windows.values()];
  }

  get(id: number): ManagedWindow | undefined {
    return this.windows.get(id);
  }

  findByPath(path: string): ManagedWindow | undefined {
    const key = norm(path);
    return this.all().find((w) => w.doc.path && norm(w.doc.path) === key);
  }

  allow(w: ManagedWindow, path: string): void {
    w.allowed.add(norm(path));
  }

  isAllowed(w: ManagedWindow, path: string): boolean {
    return w.allowed.has(norm(path));
  }

  create(initial: InitialDocument): ManagedWindow {
    const stored = this.o.loadState();
    const open = this.all().map((w) => w.win);
    let bounds: Partial<Rectangle> = { width: stored?.width ?? 1400, height: stored?.height ?? 900 };
    if (stored?.x !== undefined && stored.y !== undefined && onScreen({ x: stored.x, y: stored.y, width: stored.width, height: stored.height })) bounds = { ...bounds, x: stored.x, y: stored.y };
    const last = open.at(-1);
    if (last) {
      const b = last.getNormalBounds();
      bounds = { ...bounds, x: b.x + 30, y: b.y + 30 };
    }
    const win = new BrowserWindow({
      ...bounds,
      minWidth: 800,
      minHeight: 500,
      show: false,
      title: 'Freeform-Planner',
      // the app's background colour, so there is no white flash before the page has loaded
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#15181e' : '#f4f5f7',
      autoHideMenuBar: true,
      webPreferences: {
        preload: this.o.preload,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        spellcheck: false,
        devTools: this.o.isDev || testMode || process.env.FFP_DEVTOOLS === '1',
      },
    });
    const w: ManagedWindow = { id: win.webContents.id, win, key: randomUUID(), doc: { path: null, dirty: false, empty: true, title: '' }, initial, allowed: new Set(), forceClose: false };
    if (initial.kind === 'file') this.allow(w, initial.path);
    if (initial.kind === 'recovery' && initial.path) this.allow(w, initial.path);
    this.windows.set(w.id, w);

    if (stored?.maximized && !last) win.maximize();
    win.once('ready-to-show', () => win.show());

    // navigation and new windows are never allowed; links open in the system browser
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//.test(url)) void shell.openExternal(url);
      return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (e, url) => {
      if (url !== win.webContents.getURL()) e.preventDefault();
    });
    win.webContents.on('before-input-event', (e, input) => {
      if (input.type !== 'keyDown') return;
      const key = input.key.toLowerCase();
      // no reloading the page (F5 reloads the libraries), DevTools only in development
      if ((input.control || input.meta) && key === 'r') e.preventDefault();
      if (key === 'f12' && (this.o.isDev || process.env.FFP_DEVTOOLS === '1')) {
        win.webContents.toggleDevTools();
        e.preventDefault();
      }
    });

    const remember = () => {
      if (win.isDestroyed() || win.isMinimized()) return;
      const b = win.getNormalBounds();
      this.o.saveState({ x: b.x, y: b.y, width: b.width, height: b.height, maximized: win.isMaximized() });
    };
    win.on('resized', remember);
    win.on('moved', remember);
    win.on('maximize', remember);
    win.on('unmaximize', remember);

    win.on('close', (e) => {
      remember();
      if (w.forceClose || !w.doc.dirty || (testMode && this.quitting)) return;
      e.preventDefault();
      void this.askBeforeClose(w);
    });
    win.on('closed', () => {
      this.windows.delete(w.id);
      this.o.onClosed(w);
    });

    void win.loadURL(this.o.url);
    return w;
  }

  private async askBeforeClose(w: ManagedWindow): Promise<void> {
    const name = w.doc.path ? basename(w.doc.path) : w.doc.title || 'Untitled';
    const choice = await showMessage(w.win, {
      type: 'warning',
      message: `Save changes to ${name} before closing?`,
      detail: 'Your changes are lost if you do not save them.',
      buttons: ['Save', "Don't save", 'Cancel'],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    });
    if (choice === 0) w.win.webContents.send(CH.winSaveBeforeClose);
    else if (choice === 1) this.forceClose(w);
    else this.quitting = false;
  }

  forceClose(w: ManagedWindow): void {
    w.forceClose = true;
    if (!w.win.isDestroyed()) w.win.close();
  }

  focus(w: ManagedWindow): void {
    if (w.win.isMinimized()) w.win.restore();
    w.win.focus();
  }
}
