/** Where the app keeps its data: next to the executable (portable), or in the user profile when
 * that folder is not writable. Resolved before app.whenReady() so Chromium's own files go there
 * too. */
import { accessSync, constants, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const DATA_DIR_NAME = 'FreeformPlanner-data';

export interface AppPaths {
  dataDir: string;
  dataDirFallback: boolean;
  settingsFile: string;
  recoveryDir: string;
  librariesDir: string;
  chromiumDir: string;
  builtinLibrary: string;
  examplesDir: string;
  /** renderer bundle (dist/) */
  rendererDir: string;
}

export interface PathInputs {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  isPackaged: boolean;
  execPath: string;
  /** process.resourcesPath of a packaged app */
  resourcesPath: string;
  /** app.getAppPath(): app/ in development, resources/app.asar when packaged */
  appRoot: string;
  appData: string;
}

export function isWritableDir(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.W_OK);
    // access() is unreliable on Windows (ACLs, read-only media): really write a file
    const probe = join(dir, `.write-test-${process.pid}`);
    writeFileSync(probe, '');
    rmSync(probe);
    return true;
  } catch {
    return false;
  }
}

/** The folder the portable data folder lives in: next to the .exe, or next to the AppImage. */
export function portableBase(i: PathInputs): string {
  if (i.env.APPIMAGE) return dirname(i.env.APPIMAGE);
  if (i.env.PORTABLE_EXECUTABLE_DIR) return i.env.PORTABLE_EXECUTABLE_DIR;
  // during development the "executable" is Electron inside node_modules
  return i.isPackaged ? dirname(i.execPath) : join(i.appRoot, '.dev-data');
}

export function profileDataDir(i: PathInputs): string {
  return i.platform === 'win32' ? join(i.appData, 'Freeform-Planner') : join(i.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'freeform-planner');
}

export function resolveAppPaths(i: PathInputs, writable: (dir: string) => boolean = isWritableDir): AppPaths {
  let dataDir: string;
  let dataDirFallback = false;
  if (i.env.FFP_DATA_DIR) dataDir = resolve(i.env.FFP_DATA_DIR);
  else {
    const base = portableBase(i);
    dataDir = i.isPackaged ? join(base, DATA_DIR_NAME) : base;
    if (!writable(dataDir)) {
      dataDir = profileDataDir(i);
      dataDirFallback = true;
    }
  }
  const resources = i.isPackaged ? i.resourcesPath : i.appRoot;
  return {
    dataDir,
    dataDirFallback,
    settingsFile: join(dataDir, 'settings.json'),
    recoveryDir: join(dataDir, 'recovery'),
    librariesDir: join(dataDir, 'libraries'),
    chromiumDir: join(dataDir, 'chromium'),
    builtinLibrary: join(resources, 'library', 'builtin'),
    examplesDir: join(resources, 'examples'),
    rendererDir: join(i.appRoot, 'dist'),
  };
}

/** Paths inside the data folder are stored relative to it, so the portable folder can move
 * (USB stick, another drive letter); others stay absolute. */
export function toStoredPath(dataDir: string, path: string): string {
  const rel = relative(dataDir, path);
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel.replace(/\\/g, '/') : path;
}

export function fromStoredPath(dataDir: string, stored: string): string {
  return isAbsolute(stored) ? stored : resolve(dataDir, stored);
}

/** True when `path` is `root` or inside it. */
export function isInside(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}
