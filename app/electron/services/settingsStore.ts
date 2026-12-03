/** settings.json in the data folder: app settings, the global library list, recent files. */
import { readFileSync } from 'node:fs';
import type { GlobalLibraryEntry, SettingsFile, WindowState } from '../ipc';
import { atomicWrite } from './atomicWrite';
import { fromStoredPath, toStoredPath } from './appPaths';

export const MAX_RECENT = 10;

export function defaultSettingsFile(): SettingsFile {
  return { settings: {}, libraries: [], recentFiles: [], watchLibraries: true, openInNewWindow: true };
}

/** Reads and normalises a stored settings file (unknown or broken entries are dropped). */
export function parseSettingsFile(text: string, dataDir: string): SettingsFile {
  const d = defaultSettingsFile();
  let data: Partial<Record<keyof SettingsFile, unknown>>;
  try {
    data = JSON.parse(text) as typeof data;
  } catch {
    return d;
  }
  if (typeof data !== 'object' || data === null) return d;
  const libraries = Array.isArray(data.libraries)
    ? data.libraries
        .filter((e): e is GlobalLibraryEntry => typeof e === 'object' && e !== null && typeof (e as GlobalLibraryEntry).path === 'string')
        .map((e) => ({ path: fromStoredPath(dataDir, e.path), enabled: e.enabled !== false }))
    : d.libraries;
  const recentFiles = Array.isArray(data.recentFiles) ? data.recentFiles.filter((f): f is string => typeof f === 'string').slice(0, MAX_RECENT) : d.recentFiles;
  return {
    settings: data.settings ?? d.settings,
    libraries,
    recentFiles,
    watchLibraries: typeof data.watchLibraries === 'boolean' ? data.watchLibraries : d.watchLibraries,
    openInNewWindow: typeof data.openInNewWindow === 'boolean' ? data.openInNewWindow : d.openInNewWindow,
    ...(isWindowState(data.window) && { window: data.window }),
  };
}

function isWindowState(v: unknown): v is WindowState {
  const w = v as WindowState;
  return typeof v === 'object' && v !== null && Number.isFinite(w.width) && Number.isFinite(w.height) && typeof w.maximized === 'boolean';
}

export function serializeSettingsFile(s: SettingsFile, dataDir: string): string {
  const stored = { ...s, libraries: s.libraries.map((e) => ({ path: toStoredPath(dataDir, e.path), enabled: e.enabled })) };
  return JSON.stringify(stored, null, 1) + '\n';
}

export function addRecent(list: string[], path: string): string[] {
  const same = (a: string) => (process.platform === 'win32' ? a.toLowerCase() === path.toLowerCase() : a === path);
  return [path, ...list.filter((p) => !same(p))].slice(0, MAX_RECENT);
}

export class SettingsStore {
  private value: SettingsFile;
  private writing: Promise<void> = Promise.resolve();
  /** true when there was no settings file yet (first start with this data folder) */
  readonly firstRun: boolean;

  constructor(
    private file: string,
    private dataDir: string,
  ) {
    let text: string | null = null;
    try {
      text = readFileSync(file, 'utf-8');
    } catch {
      /* first start */
    }
    this.firstRun = text === null;
    this.value = text === null ? defaultSettingsFile() : parseSettingsFile(text, dataDir);
  }

  get(): SettingsFile {
    return this.value;
  }

  update(patch: Partial<SettingsFile>): SettingsFile {
    this.value = { ...this.value, ...patch };
    const text = serializeSettingsFile(this.value, this.dataDir);
    // writes are serialised so an older state never overwrites a newer one
    this.writing = this.writing.then(() => atomicWrite(this.file, text)).catch((e) => console.error('[settings] write failed', e));
    return this.value;
  }

  flush(): Promise<void> {
    return this.writing;
  }
}
