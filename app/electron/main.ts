/** Electron main process: data folder, settings, libraries, project files and windows. The
 * renderer reaches all of this only through the IPC handlers registered here, and every payload
 * is validated before use. */
import { app, ipcMain, Menu, session, shell, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import { existsSync, mkdirSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { z } from 'zod';
import { CH, schemas, type InitialDocument, type OpenedFile, type SettingsFile } from './ipc';
import { fromStoredPath, isInside, resolveAppPaths } from './services/appPaths';
import { atomicWrite } from './services/atomicWrite';
import { showMessage, showOpen, showSave, testMode } from './services/dialogs';
import { setupPermissions } from './services/hid';
import { LibraryService } from './services/libraryService';
import { readProject, Recovery, stampOf, writeProject } from './services/projectFiles';
import { APP_ORIGIN, handleProtocols, registerSchemes } from './services/protocols';
import { addRecent, SettingsStore } from './services/settingsStore';
import { WindowManager, type ManagedWindow } from './services/windowManager';

const devServer = process.env.FFP_DEV_SERVER_URL;

registerSchemes();

const paths = resolveAppPaths({
  env: process.env,
  platform: process.platform,
  isPackaged: app.isPackaged,
  execPath: process.execPath,
  resourcesPath: process.resourcesPath,
  appRoot: app.getAppPath(),
  appData: app.getPath('appData'),
});
mkdirSync(paths.chromiumDir, { recursive: true });
app.setPath('userData', paths.chromiumDir);
app.setAppLogsPath(join(paths.chromiumDir, 'logs'));

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

const settings = new SettingsStore(paths.settingsFile, paths.dataDir);
const recovery = new Recovery(paths.recoveryDir);
let libraries: LibraryService;

const windows = new WindowManager({
  preload: join(__dirname, 'preload.cjs'),
  url: devServer ?? `${APP_ORIGIN}/index.html`,
  isDev: !!devServer,
  loadState: () => settings.get().window,
  saveState: (window) => settings.update({ window }),
  onClosed: (w) => {
    void recovery.clear(w.key);
    void libraries?.releaseWindow(w.id);
  },
});

// ------------------------------------------------------------------ helpers

function trusted(e: IpcMainInvokeEvent | IpcMainEvent): ManagedWindow {
  const w = windows.get(e.sender.id);
  const url = e.senderFrame?.url ?? '';
  const ok = url.startsWith(`${APP_ORIGIN}/`) || (!!devServer && url.startsWith(devServer));
  if (!w || !ok) throw new Error('IPC from an unknown sender');
  return w;
}

function handle<S extends z.ZodType>(channel: string, schema: S | null, fn: (w: ManagedWindow, args: z.infer<S>) => unknown): void {
  ipcMain.handle(channel, (e, ...args: unknown[]) => {
    const w = trusted(e);
    const parsed = schema ? schema.parse(args) : (args as z.infer<S>);
    return fn(w, parsed);
  });
}

function updateSettings(patch: Partial<SettingsFile>, from?: ManagedWindow): SettingsFile {
  const before = settings.get();
  const next = settings.update(patch);
  if (patch.watchLibraries !== undefined && patch.watchLibraries !== before.watchLibraries) libraries.setWatch(patch.watchLibraries);
  for (const w of windows.all()) if (w !== from || patch.recentFiles) w.win.webContents.send(CH.settingsChanged, next);
  return next;
}

function remember(w: ManagedWindow, path: string): void {
  windows.allow(w, path);
  updateSettings({ recentFiles: addRecent(settings.get().recentFiles, path) });
}

async function setGlobalLibraries(list: SettingsFile['libraries']): Promise<void> {
  updateSettings({ libraries: list });
  await libraries.setGlobalList(list);
}

/** Opens files from the command line or a second launch: focuses windows that have them open,
 * uses an empty window, or opens new windows. */
async function openFiles(files: string[]): Promise<void> {
  for (const path of files) {
    const existing = windows.findByPath(path);
    if (existing) {
      windows.focus(existing);
      continue;
    }
    let file: OpenedFile;
    try {
      file = await readProject(path);
    } catch (e) {
      await showMessage(null, { type: 'error', message: `Could not open ${basename(path)}`, detail: (e as Error).message, buttons: ['OK'] });
      continue;
    }
    const empty = windows.all().find((w) => w.doc.empty && !w.doc.dirty);
    if (empty) {
      remember(empty, path);
      empty.win.webContents.send(CH.winOpenFile, file);
      windows.focus(empty);
    } else {
      const w = windows.create({ kind: 'file', ...file });
      remember(w, path);
    }
  }
}

function filesFromArgv(argv: string[], cwd = process.cwd()): string[] {
  return argv
    .slice(1)
    .filter((a) => !a.startsWith('-') && /\.json$/i.test(a))
    .map((a) => (isAbsolute(a) ? a : resolve(cwd, a)))
    .filter((a) => existsSync(a));
}

function projectDir(w: ManagedWindow): string {
  if (!w.doc.path) throw new Error('Save the project first: project libraries are stored relative to the project file.');
  return dirname(w.doc.path);
}

// ------------------------------------------------------------------ IPC

function registerIpc(): void {
  handle(CH.appInfo, null, () => ({ version: app.getVersion(), platform: process.platform, dataDir: paths.dataDir, dataDirFallback: paths.dataDirFallback, isPackaged: app.isPackaged }));
  handle(CH.initialDocument, null, (w): InitialDocument => w.initial);

  handle(CH.settingsGet, null, () => settings.get());
  handle(CH.settingsUpdate, schemas.settingsPatch, (w, patch) => {
    // the library list is changed through the library calls, which check the paths
    const { libraries: _, ...rest } = patch;
    return updateSettings(rest as Partial<SettingsFile>, w);
  });

  handle(CH.libList, null, (w) => libraries.listFor(w.id));
  handle(CH.libWrite, schemas.libWrite, (w, [h, kind, id, item]) => libraries.write(w.id, h, kind, id, item));
  handle(CH.libRemove, schemas.libRemove, (w, [h, kind, id]) => libraries.remove(w.id, h, kind, id));
  handle(CH.libResolveConflict, schemas.libResolveConflict, (w, [h, kind, id, keep]) => libraries.resolveConflict(w.id, h, kind, id, keep));
  handle(CH.libFlush, null, () => libraries.flush());
  handle(CH.libReload, null, () => libraries.reload());
  handle(CH.libAddExisting, null, async (w) => {
    const picked = await showOpen(w.win, { title: 'Add library folder', properties: ['openDirectory'] });
    if (!picked) return null;
    const root = picked[0]!;
    const problem = await LibraryService.check(root);
    if (problem) throw new Error(problem);
    await setGlobalLibraries([...settings.get().libraries.filter((e) => resolve(e.path) !== resolve(root)), { path: root, enabled: true }]);
    return root;
  });
  handle(CH.libCreate, schemas.libCreate, async (w, [name]) => {
    mkdirSync(paths.librariesDir, { recursive: true });
    const picked = await showOpen(w.win, { title: `Where should the library "${name}" be created?`, defaultPath: paths.librariesDir, properties: ['openDirectory', 'createDirectory'] });
    if (!picked) return null;
    const root = await LibraryService.createFolder(picked[0]!, name);
    await setGlobalLibraries([...settings.get().libraries, { path: root, enabled: true }]);
    return root;
  });
  handle(CH.libRemoveFromList, schemas.libPath, async (_w, [path]) => {
    await setGlobalLibraries(settings.get().libraries.filter((e) => resolve(e.path) !== resolve(path)));
  });
  handle(CH.libSetGlobal, schemas.libSetGlobal, async (_w, [entries]) => {
    // reorder, enable, disable or remove: no new paths from the renderer
    const known = new Set(settings.get().libraries.map((e) => resolve(e.path)));
    if (entries.some((e) => !known.has(resolve(e.path)))) throw new Error('Unknown library path');
    await setGlobalLibraries(entries);
  });
  handle(CH.libRename, schemas.libRename, (_w, [h, name]) => libraries.rename(h, name));
  handle(CH.libImportModel, schemas.handleOnly, async (w, [h]) => {
    const picked = await showOpen(w.win, { title: 'Import 3D model', filters: [{ name: 'Wavefront OBJ', extensions: ['obj'] }], properties: ['openFile'] });
    return picked ? libraries.importModel(h, picked[0]!) : null;
  });
  handle(CH.libCopyModel, schemas.libCopyModel, (_w, [from, path, to, toPath]) => libraries.copyModel(from, path, to, toPath));
  handle(CH.libWriteModel, schemas.libWriteModel, (_w, [h, path, model]) => libraries.writeModel(h, path, model));
  handle(CH.libReadModel, schemas.libReadModel, (_w, [h, path]) => libraries.readModel(h, path));
  handle(CH.libSetProject, schemas.libSetProject, async (w, [rel]) => {
    const dir = rel.length ? projectDir(w) : '';
    await libraries.setProjectLibraries(
      w.id,
      rel.map((r) => resolve(dir, r)),
    );
  });
  handle(CH.libPickProject, null, async (w) => {
    const dir = projectDir(w);
    const picked = await showOpen(w.win, { title: 'Add project library folder', defaultPath: dir, properties: ['openDirectory', 'createDirectory'] });
    if (!picked) return null;
    const root = picked[0]!;
    if (await LibraryService.check(root)) {
      const choice = await showMessage(w.win, { type: 'question', message: `${basename(root)} is not a library folder yet. Create a library there?`, buttons: ['Create library', 'Cancel'], cancelId: 1 });
      if (choice !== 0) return null;
      await LibraryService.createFolder(root, basename(root), true);
    }
    const rel = relative(dir, root).replace(/\\/g, '/');
    return rel.startsWith('..') || isAbsolute(rel) ? rel : `./${rel}`;
  });
  handle(CH.libReveal, schemas.handleOnly, async (_w, [h]) => {
    const root = libraries.rootOf(h);
    if (root) await shell.openPath(root);
  });

  handle(CH.projOpen, null, async (w) => {
    const picked = await showOpen(w.win, { title: 'Open project', filters: [{ name: 'Freeform-Planner project', extensions: ['json'] }], properties: ['openFile'] });
    if (!picked) return null;
    const file = await readProject(picked[0]!);
    remember(w, file.path);
    return file;
  });
  handle(CH.projOpenPath, schemas.projOpenPath, async (w, [path]) => {
    const file = await readProject(resolve(path));
    remember(w, file.path);
    return file;
  });
  handle(CH.projSave, schemas.projSave, async (w, [text, path, suggested]) => {
    let target = path && windows.isAllowed(w, path) ? path : null;
    if (!target) {
      const lastDir = settings.get().recentFiles[0] ? dirname(settings.get().recentFiles[0]!) : app.getPath('documents');
      const chosen = await showSave(w.win, {
        title: 'Save project',
        defaultPath: path ? path : join(lastDir, suggested),
        filters: [{ name: 'Freeform-Planner project', extensions: ['ffp.json'] }],
      });
      if (!chosen) return null;
      target = /\.json$/i.test(chosen) ? chosen : `${chosen}.ffp.json`;
    }
    await writeProject(target, text);
    remember(w, target);
    return target;
  });
  handle(CH.projExample, null, async (): Promise<OpenedFile> => {
    const name = 'transistor-blinker.ffp.json';
    return { path: name, text: await readFile(join(paths.examplesDir, name), 'utf-8') };
  });
  handle(CH.projStat, schemas.projOpenPath, (w, [path]) => (windows.isAllowed(w, path) ? stampOf(path) : null));
  handle(CH.projExportObj, schemas.projExportObj, async (w, [suggested, obj, mtl]) => {
    const chosen = await showSave(w.win, { title: 'Export OBJ', defaultPath: suggested, filters: [{ name: 'Wavefront OBJ', extensions: ['obj'] }] });
    if (!chosen) return null;
    const objPath = /\.obj$/i.test(chosen) ? chosen : `${chosen}.obj`;
    const mtlPath = objPath.replace(/\.obj$/i, '.mtl');
    await atomicWrite(objPath, obj.replace(/^mtllib .*$/m, `mtllib ${basename(mtlPath)}`));
    await atomicWrite(mtlPath, mtl);
    return objPath;
  });
  handle(CH.recoveryWrite, schemas.recoveryWrite, (w, [text, path]) => recovery.write(w.key, text, path));
  handle(CH.recoveryClear, null, (w) => recovery.clear(w.key));

  ipcMain.on(CH.winSetDocument, (e, ...args: unknown[]) => {
    const w = trusted(e);
    const [doc] = schemas.winSetDocument.parse(args);
    w.doc = doc;
  });
  handle(CH.winOpen, schemas.winOpen, async (_w, [path]) => {
    if (path) await openFiles([path]);
    else windows.create({ kind: 'empty' });
  });
  handle(CH.winRouteOpen, schemas.projOpenPath, async (w, [path]) => {
    const existing = windows.findByPath(path);
    if (existing) {
      windows.focus(existing);
      return false;
    }
    if (settings.get().openInNewWindow && !w.doc.empty) {
      const file = await readProject(resolve(path));
      remember(windows.create({ kind: 'file', ...file }), file.path);
      return false;
    }
    return true;
  });
  handle(CH.winMessageBox, schemas.winMessageBox, (w, [opts]) => showMessage(w.win, { ...opts, noLink: true }));
  ipcMain.on(CH.winCloseAfterSave, (e, ...args: unknown[]) => {
    const w = trusted(e);
    const [saved] = schemas.winCloseAfterSave.parse(args);
    if (saved) windows.forceClose(w);
    else windows.quitting = false;
  });
}

// ------------------------------------------------------------------ lifecycle

app.on('second-instance', (_e, argv, workingDirectory) => {
  const files = filesFromArgv(argv, workingDirectory);
  if (files.length) void openFiles(files);
  else {
    const w = windows.all()[0];
    if (w) windows.focus(w);
    else windows.create({ kind: 'empty' });
  }
});

app.on('before-quit', () => {
  windows.quitting = true;
});

app.on('window-all-closed', () => {
  void Promise.all([libraries?.flush(), settings.flush()]).finally(() => app.quit());
});

async function firstRunLibrary(): Promise<void> {
  if (!settings.firstRun || settings.get().libraries.length) return;
  // a place for the user's own parts right away; more can be added in Edit > Libraries
  let root = join(paths.librariesDir, 'My parts');
  if (!existsSync(join(root, 'library.json'))) {
    mkdirSync(paths.librariesDir, { recursive: true });
    root = await LibraryService.createFolder(paths.librariesDir, 'My parts');
  }
  settings.update({ libraries: [{ path: root, enabled: true }] });
}

async function offerRecovery(): Promise<InitialDocument[]> {
  const leftovers = await recovery.leftovers();
  if (!leftovers.length) return [];
  const names = leftovers.map((r) => `• ${r.path ? basename(r.path) : 'Untitled project'} (${new Date(r.savedAt).toLocaleString()})`).join('\n');
  const choice = await showMessage(null, {
    type: 'question',
    message: 'Freeform-Planner did not close properly. Restore your unsaved work?',
    detail: names,
    buttons: ['Restore', 'Discard'],
    defaultId: 0,
    cancelId: 1,
  });
  // restored windows write recovery files of their own as soon as they have loaded
  await Promise.all(leftovers.map((r) => rm(r.file, { force: true })));
  return choice === 0 ? leftovers.map((r): InitialDocument => ({ kind: 'recovery', path: r.path, text: r.text, savedAt: r.savedAt })) : [];
}

void app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  setupPermissions(session.defaultSession);
  await firstRunLibrary();
  libraries = new LibraryService({
    builtinRoot: paths.builtinLibrary,
    windows: () => windows.all().map((w) => w.id),
    send: (id, event) => windows.get(id)?.win.webContents.send(CH.libEvent, event),
    watch: settings.get().watchLibraries,
  });
  await libraries.init(settings.get().libraries.map((e) => ({ ...e, path: fromStoredPath(paths.dataDir, e.path) })));
  handleProtocols(paths.rendererDir, (h) => libraries.rootOf(h));
  registerIpc();

  const restored = await offerRecovery();
  for (const doc of restored) {
    const w = windows.create(doc);
    if (doc.kind === 'recovery' && doc.path) windows.allow(w, doc.path);
  }
  const files = filesFromArgv(process.argv);
  if (files.length) await openFiles(files);
  if (!windows.all().length) windows.create({ kind: 'empty' });
});

// for tests: the main process is reachable through electronApp.evaluate()
if (testMode) Object.assign(globalThis, { __ffpMain: { paths, settings, windows: () => windows, libraries: () => libraries, isInside } });
