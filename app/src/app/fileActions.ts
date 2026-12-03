/** New / Open / Save and everything around project files: native dialogs, real paths, recent
 * files, models embedded on save, and copying parts from a project into a library. */
import {
  emptyProject,
  embedFileModels,
  FileFormatError,
  loadProjectText,
  planCopyToLibrary,
  projectModelFiles,
  saveProjectText,
  updateFromLibrary,
  type EmbeddedModel,
  type Project,
} from '../core';
import { errorMessage, host, type OpenedFile } from './host';
import { apply, applyLibrary, builtinNamed, getState, isDirty, isEmptyDocument, loadDocument, markSaved, notify, setState, setView } from './store';

function announceLoaded(): void {
  window.dispatchEvent(new Event('ffp:document-loaded'));
}

export function documentTitle(s = getState()): string {
  return s.fileName ?? (s.history.present.name || 'Untitled');
}

/** Asks what to do with unsaved changes. Returns false when the user cancelled. */
export async function confirmDiscard(action = 'continuing'): Promise<boolean> {
  const s = getState();
  if (!isDirty(s)) return true;
  const choice = await host.window.messageBox({
    type: 'warning',
    message: `Save changes to ${documentTitle(s)} before ${action}?`,
    detail: 'Your changes are lost if you do not save them.',
    buttons: ['Save', "Don't save", 'Cancel'],
    defaultId: 0,
    cancelId: 2,
  });
  if (choice === 2) return false;
  if (choice === 0) return saveProject();
  return true;
}

export async function newProject(): Promise<void> {
  if (!(await confirmDiscard('starting a new project'))) return;
  loadDocument(emptyProject(), null);
  setView('schematic');
  announceLoaded();
}

/** Loads project text into this window. `path` is null for templates and recovered untitled work. */
export function openProjectText(name: string, text: string, path: string | null, stamp: { mtimeMs: number; size: number } | null = null): boolean {
  try {
    const { project, warnings } = loadProjectText(text, getState().library, { builtin: builtinNamed() });
    const isProjectFile = /\.ffp\.json$/i.test(name);
    // other .json files (converted v0.1.x projects) are imports: saving must not overwrite them
    const filePath = isProjectFile ? path : null;
    loadDocument(isProjectFile ? project : { ...project, name: name.replace(/\.json$/i, '') }, filePath, filePath ? stamp : null);
    for (const w of warnings) notify('warning', w);
    if (!isProjectFile) notify('info', `Imported ${name}. Use Save to store it in the current format.`);
    announceLoaded();
    return true;
  } catch (e) {
    const msg = e instanceof FileFormatError ? e.message : errorMessage(e);
    notify('error', `Could not open ${name}: ${msg}`);
    return false;
  }
}

async function openFile(file: OpenedFile): Promise<boolean> {
  const stamp = await host.project.stat(file.path).catch(() => null);
  return openProjectText(baseName(file.path), file.text, file.path, stamp);
}

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

/** File > Open: a dialog, then this window or a new one (see the "open in new window" setting). */
export async function openProject(): Promise<void> {
  try {
    const file = await host.project.open();
    if (file) await openPath(file.path, file);
  } catch (e) {
    notify('error', `Could not open the file: ${errorMessage(e)}`);
  }
}

/** Opens a file from the recent list, a drop or a dialog: focuses the window that already has it,
 * opens a new window, or opens it here. */
export async function openPath(path: string, file?: OpenedFile): Promise<void> {
  try {
    const here = await host.window.routeOpen(path);
    if (!here) return;
    if (!isEmptyDocument(getState()) && !(await confirmDiscard('opening another project'))) return;
    await openFile(file ?? (await host.project.openPath(path)));
  } catch (e) {
    notify('error', `Could not open ${baseName(path)}: ${errorMessage(e)}`);
  }
}

/** A file the shell wants this window to show (command line, second launch). */
export async function openFromShell(file: OpenedFile): Promise<void> {
  if (!isEmptyDocument(getState()) && !(await confirmDiscard('opening another project'))) return;
  await openFile(file);
}

export async function openExample(): Promise<void> {
  if (!isEmptyDocument(getState()) && !(await confirmDiscard('opening the example'))) return;
  try {
    const file = await host.project.example();
    // examples are templates: saving must not overwrite anything
    if (openProjectText(file.path, file.text, null)) setView('layout');
  } catch (e) {
    notify('error', `Could not load the example: ${errorMessage(e)}`);
  }
}

// ------------------------------------------------------------------ models

const modelTexts = new Map<string, Promise<EmbeddedModel | null>>();

/** Forgets cached model texts of a library (the files changed). */
export function forgetModelTexts(library: string, paths: string[]): void {
  for (const p of paths) modelTexts.delete(`${library}/${p}`);
}

async function readModelText(library: string, path: string): Promise<EmbeddedModel | null> {
  const key = `${library}/${path}`;
  let p = modelTexts.get(key);
  if (!p) {
    p = host.libraries.readModel(library, path).catch(() => null);
    modelTexts.set(key, p);
  }
  return p;
}

/** The project with every library model file embedded (project files are self-contained). */
export async function withEmbeddedModels(project: Project): Promise<{ project: Project; missing: string[] }> {
  const files = projectModelFiles(project);
  const texts = new Map<string, EmbeddedModel>();
  const missing: string[] = [];
  await Promise.all(
    files.map(async (f) => {
      const t = await readModelText(f.library, f.path);
      if (t) texts.set(`${f.library}/${f.path}`, t);
      else missing.push(f.path);
    }),
  );
  return { project: embedFileModels(project, (l, p) => texts.get(`${l}/${p}`)), missing };
}

// ------------------------------------------------------------------ save

/** Saves (Save as with `saveAs` or for untitled projects). Returns true when the file was written. */
export async function saveProject(saveAs = false): Promise<boolean> {
  const s = getState();
  const project = s.history.present;
  const suggested = `${(project.name || 'project').replace(/[^\w-]+/g, '_')}.ffp.json`;
  try {
    const { project: complete, missing } = await withEmbeddedModels(project);
    if (missing.length) notify('warning', `These models could not be read and are stored as links to their library: ${missing.join(', ')}`);
    const target = saveAs ? null : s.filePath;
    const path = await host.project.save(saveProjectText(complete), target, target ? baseName(target) : suggested);
    if (!path) return false;
    const stamp = await host.project.stat(path).catch(() => null);
    markSaved(path, stamp, project);
    notify('info', `Saved ${baseName(path)}`);
    return true;
  } catch (e) {
    notify('error', `Could not save: ${errorMessage(e)}`);
    return false;
  }
}

// ------------------------------------------------------------------ external changes

let checking = false;

/** The open project file changed on disk (e.g. git checkout): offer to reload it. */
export async function checkExternalChange(): Promise<void> {
  const s = getState();
  if (checking || !s.filePath || !s.fileStamp) return;
  checking = true;
  try {
    const now = await host.project.stat(s.filePath);
    if (!now || (now.mtimeMs === s.fileStamp.mtimeMs && now.size === s.fileStamp.size)) return;
    const dirty = isDirty(getState());
    const choice = await host.window.messageBox({
      type: 'question',
      message: `${baseName(s.filePath)} was changed by another program.`,
      detail: dirty ? 'Reload it from disk and discard your unsaved changes, or keep your version?' : 'Reload it from disk?',
      buttons: dirty ? ['Reload and discard', 'Keep mine'] : ['Reload', 'Keep'],
      defaultId: dirty ? 1 : 0,
      cancelId: 1,
    });
    if (choice === 0) await openFile(await host.project.openPath(s.filePath));
    // keep: do not ask again for this version of the file
    else setState({ fileStamp: now });
  } catch {
    /* file gone or unreadable: nothing to reload */
  } finally {
    checking = false;
  }
}

// ------------------------------------------------------------------ project and libraries

/** Replaces embedded parts by their library version (the selected parts, or all). */
export function updatePartsFromLibrary(partKeys?: string[]): void {
  const before = getState().history.present;
  apply((p) => updateFromLibrary(p, getState().library, partKeys));
  const changed = getState().history.present !== before;
  notify('info', changed ? 'Parts were updated from their libraries.' : 'All parts are up to date.');
}

/** Copies parts of the project (with symbols, footprints and models) into a library. */
export async function copyPartsToLibrary(handle: string, partKeys: string[]): Promise<void> {
  const target = getState().libraries.find((l) => l.handle === handle);
  if (!target || target.readOnly) return;
  const plan = planCopyToLibrary(getState().history.present, partKeys, target.items);
  try {
    const paths = new Map<string, string>();
    for (const m of plan.models) {
      const written =
        'obj' in m.model
          ? await host.libraries.writeModel(handle, m.path, m.model)
          : await host.libraries.copyModel(m.model.library, m.model.path, handle, m.path);
      paths.set(m.path, written);
    }
    let items = target.items;
    for (const { kind, id, item } of plan.items) {
      let stored = item;
      if (kind === 'footprints') {
        const fp = item as Project['library']['footprints'][string];
        if (fp.model.kind === 'file') stored = { ...fp, model: { kind: 'file', path: paths.get(fp.model.path) ?? fp.model.path } };
      }
      items = { ...items, [kind]: { ...items[kind], [id]: stored } };
    }
    // one undo step in the library; the items are written like any other edit
    applyLibrary(() => items, null, handle);
    const parts = plan.items.filter((i) => i.kind === 'parts').length;
    notify('info', `Copied ${parts} part${parts === 1 ? '' : 's'} into ${target.meta?.name ?? 'the library'}.`);
  } catch (e) {
    notify('error', `Could not copy the parts: ${errorMessage(e)}`);
  }
}
