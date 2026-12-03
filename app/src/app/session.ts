/** Connects a window to the desktop shell: settings, libraries (and their changes), the document
 * the window was opened for, crash recovery, the window title and closing. */
import { saveProjectText, type LibraryItem } from '../core';
import { invalidateModels } from '../layout3d/models';
import { checkExternalChange, documentTitle, forgetModelTexts, openFromShell, openProjectText, saveProject } from './fileActions';
import { errorMessage, host, type LibraryEvent, type LibraryInfo, type SettingsFile } from './host';
import { mergeSettings, type Settings } from './settings';
import { getState, isDirty, isEmptyDocument, notify, rebaseHistory, setLibraries, setLibraryWriter, setState, subscribe, updateLibrary } from './store';

const RECOVERY_DELAY_MS = 500;
const SETTINGS_DELAY_MS = 300;

/** A reloaded library keeps its items object (and undo history) when nothing changed. */
function keepUnchanged(next: LibraryInfo[]): LibraryInfo[] {
  const old = new Map(getState().libraries.map((l) => [l.handle, l]));
  return next.map((l) => {
    const prev = old.get(l.handle);
    return prev && JSON.stringify(prev.items) === JSON.stringify(l.items) ? { ...l, items: prev.items } : l;
  });
}

function onLibraryEvent(e: LibraryEvent): void {
  if (e.type === 'list') {
    setLibraries(keepUnchanged(e.libraries));
    return;
  }
  const lib = getState().libraries.find((l) => l.handle === e.handle);
  if (!lib) return;
  if (e.type === 'models') {
    if (e.changed.length && lib.meta) {
      invalidateModels(lib.meta.id, e.changed);
      forgetModelTexts(lib.meta.id, e.changed);
    }
    updateLibrary(e.handle, (l) => ({ ...l, models: e.models, modelHashes: e.modelHashes }));
    return;
  }
  for (const c of e.changes) {
    if (c.conflict) {
      setState((s) => ({ libraryConflicts: [...s.libraryConflicts.filter((x) => !(x.handle === e.handle && x.kind === c.kind && x.id === c.id)), { handle: e.handle, kind: c.kind, id: c.id, disk: c.item }] }));
      continue;
    }
    applyItemChange(e.handle, c.kind, c.id, c.item, c.error);
  }
}

/** Takes over an item version from elsewhere (another window, the disk). */
export function applyItemChange(handle: string, kind: LibraryInfo['itemErrors'][number]['kind'], id: string, item: LibraryItem | null, error: LibraryInfo['itemErrors'][number] | null = null): void {
  const s = getState();
  const h = s.libraryHistories[handle];
  const histories = h ? { ...s.libraryHistories, [handle]: rebaseHistory(h, kind, id, item) } : s.libraryHistories;
  updateLibrary(
    handle,
    (l) => {
      const items = { ...(l.items[kind] as Record<string, LibraryItem>) };
      if (item) items[id] = item;
      else delete items[id];
      const nextItems = h ? histories[handle]!.present : { ...l.items, [kind]: items };
      return { ...l, items: nextItems, itemErrors: [...l.itemErrors.filter((x) => !(x.kind === kind && x.id === id)), ...(error ? [error] : [])] };
    },
    histories,
  );
}

/** Resolves a conflict banner: keep the version on disk or this window's edit. */
export async function resolveConflict(handle: string, kind: LibraryInfo['itemErrors'][number]['kind'], id: string, keep: 'disk' | 'mine'): Promise<void> {
  const conflict = getState().libraryConflicts.find((c) => c.handle === handle && c.kind === kind && c.id === id);
  setState((s) => ({ libraryConflicts: s.libraryConflicts.filter((c) => c !== conflict) }));
  if (!conflict) return;
  if (keep === 'disk') applyItemChange(handle, kind, id, conflict.disk);
  await host.libraries.resolveConflict(handle, kind, id, keep);
}

export async function reloadLibraries(): Promise<void> {
  try {
    await host.libraries.reload();
    notify('info', 'Libraries reloaded from disk.');
  } catch (e) {
    notify('error', `Could not reload the libraries: ${errorMessage(e)}`);
  }
}

function applySettingsFile(f: SettingsFile): void {
  const settings = mergeSettings(f.settings);
  pushedSettings = settings;
  setState({ appSettings: f, settings });
}

let pushedSettings: Settings | null = null;

/** Starts the window: loads everything from the shell, then keeps it in sync. */
export async function startSession(): Promise<() => void> {
  const [settingsFile, libraries, initial] = await Promise.all([host.settings.get(), host.libraries.list(), host.app.initialDocument()]);
  applySettingsFile(settingsFile);
  setLibraries(libraries);
  setLibraryWriter((handle, changes) => {
    for (const c of changes) {
      const done = c.item ? host.libraries.write(handle, c.kind, c.id, c.item) : host.libraries.remove(handle, c.kind, c.id);
      done.catch((e: unknown) => notify('error', `Could not save ${c.id}: ${errorMessage(e)}`));
    }
  });

  const cleanups = [
    host.libraries.onEvent(onLibraryEvent),
    host.settings.onChanged(applySettingsFile),
    host.window.onSaveBeforeClose(() => void saveProject().then((saved) => host.window.closeAfterSave(saved))),
    host.window.onOpenFile((file) => void openFromShell(file)),
  ];

  if (initial.kind === 'file') {
    const stamp = await host.project.stat(initial.path).catch(() => null);
    openProjectText(initial.path.split(/[\\/]/).pop()!, initial.text, initial.path, stamp);
  } else if (initial.kind === 'recovery') {
    const name = initial.path?.split(/[\\/]/).pop() ?? 'recovered.ffp.json';
    if (openProjectText(/\.ffp\.json$/i.test(name) ? name : `${name}.ffp.json`, initial.text, initial.path)) {
      // restored work is unsaved by definition
      const s = getState();
      setState({ savedProject: { ...s.history.present } });
      notify('info', `Restored unsaved work from ${new Date(initial.savedAt).toLocaleString()}.`);
    }
  }

  let recoveryTimer = 0;
  let settingsTimer = 0;
  let last = getState();
  let lastLibraries: string | null = null;
  const sync = () => {
    const s = getState();
    // window title and what the shell needs to know about the document
    if (s.filePath !== last.filePath || s.history.present !== last.history.present || s.savedProject !== last.savedProject || s === last) {
      const dirty = isDirty(s);
      const title = documentTitle(s);
      document.title = `${dirty ? '● ' : ''}${title} — Freeform-Planner`;
      host.window.setDocument({ path: s.filePath, dirty, empty: isEmptyDocument(s), title });
    }
    // project libraries are relative to the project file
    const libs = JSON.stringify([s.filePath, s.history.present.libraries]);
    if (libs !== lastLibraries) {
      lastLibraries = libs;
      void host.libraries.setProjectLibraries(s.filePath ? s.history.present.libraries : []).catch((e: unknown) => notify('error', `Project libraries: ${errorMessage(e)}`));
    }
    if (s.history.present !== last.history.present || s.savedProject !== last.savedProject || s.filePath !== last.filePath) {
      window.clearTimeout(recoveryTimer);
      recoveryTimer = window.setTimeout(() => {
        const now = getState();
        const done = isDirty(now) ? host.project.writeRecovery(saveProjectText(now.history.present), now.filePath) : host.project.clearRecovery();
        done.catch(() => undefined);
      }, RECOVERY_DELAY_MS);
    }
    if (s.settings !== last.settings && s.settings !== pushedSettings) {
      window.clearTimeout(settingsTimer);
      settingsTimer = window.setTimeout(() => {
        pushedSettings = getState().settings;
        void host.settings.update({ settings: pushedSettings });
      }, SETTINGS_DELAY_MS);
    }
    last = s;
  };
  sync();
  cleanups.push(subscribe(sync));

  const onFocus = () => void checkExternalChange();
  window.addEventListener('focus', onFocus);
  cleanups.push(() => window.removeEventListener('focus', onFocus));
  return () => cleanups.forEach((c) => c());
}
