/** Application state. A tiny external store (no framework) so it can be used from React views,
 * imperative Three.js code and Playwright tests alike. */
import { useSyncExternalStore } from 'react';
import {
  combineLibraries,
  commit,
  createHistory,
  diffLibrary,
  duplicateNames,
  emptyLibrarySet,
  emptyProject,
  emptySelection,
  redo as historyRedo,
  seal,
  undo as historyUndo,
  type History,
  type LibraryItem,
  type LibraryKind,
  type LibrarySet,
  type NamedLibrary,
  type Project,
  type Selection,
  type Vec2,
} from '../core';
import type { FileStamp, LibraryInfo, SettingsFile } from './host';
import { defaultSettings, type Settings } from './settings';

export type View = 'schematic' | 'layout' | 'library';

export interface AppSelection extends Selection {
  /** wires in the 3D layout */
  layoutWires: string[];
}

export interface Notice {
  id: number;
  kind: 'info' | 'warning' | 'error';
  text: string;
}

/** An item changed on disk while this window still had an edit of it waiting to be written. */
export interface LibraryConflict {
  handle: string;
  kind: LibraryKind;
  id: string;
  /** the version on disk (null: deleted) */
  disk: LibraryItem | null;
}

export interface AppState {
  history: History<Project>;
  /** every library this window sees (built-in, global list, project libraries), from the shell */
  libraries: LibraryInfo[];
  /** all usable libraries combined into one set for placing parts (see combineLibraries) */
  library: LibrarySet;
  /** undo history per library (by handle); edits are written to disk immediately */
  libraryHistories: Record<string, History<LibrarySet>>;
  /** library shown in the library view */
  activeLibrary: string | null;
  libraryConflicts: LibraryConflict[];
  view: View;
  selection: AppSelection;
  /** the open project's file; null for untitled projects */
  filePath: string | null;
  /** file name of filePath */
  fileName: string | null;
  /** modification time and size of the file when it was opened or saved */
  fileStamp: FileStamp | null;
  /** history.present at the last save; dirty when they differ */
  savedProject: Project;
  notices: Notice[];
  settings: Settings;
  /** settings.json of the shell: library list, recent files, ... */
  appSettings: SettingsFile | null;
  /** grid position of the mouse in the schematic, null while the schematic is not shown */
  schematicCursor: Vec2 | null;
  viewMenus: ViewMenus | null;
  /** SpaceMouse connection; null while no 3D view (layout, footprint editor) is shown or WebHID is missing */
  spaceMouse: { connected: boolean; connect: () => void } | null;
}

export interface MenuAction {
  label: string;
  run: () => void;
  shortcut?: string;
  /** shown as checked, e.g. the current tool */
  active?: boolean;
  testId?: string;
}

/** Menu entries contributed by the current view; the app bar adds them to File / Edit and shows Tools / View. */
export interface ViewMenus {
  /** added to the File menu */
  file?: MenuAction[];
  /** added to the Edit menu */
  edit?: MenuAction[];
  tools?: MenuAction[];
  view?: MenuAction[];
}

export const emptyAppSelection = (): AppSelection => ({ ...emptySelection(), layoutWires: [] });

function initialState(): AppState {
  const project = emptyProject();
  return {
    history: createHistory(project),
    libraries: [],
    library: emptyLibrarySet(),
    libraryHistories: {},
    activeLibrary: null,
    libraryConflicts: [],
    view: 'schematic',
    selection: emptyAppSelection(),
    filePath: null,
    fileName: null,
    fileStamp: null,
    savedProject: project,
    notices: [],
    settings: defaultSettings,
    appSettings: null,
    schematicCursor: null,
    viewMenus: null,
    spaceMouse: null,
  };
}

let state = initialState();
const listeners = new Set<() => void>();

export function getState(): AppState {
  return state;
}

export function setState(patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)): void {
  const p = typeof patch === 'function' ? patch(state) : patch;
  state = { ...state, ...p };
  for (const l of listeners) l();
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useApp<T>(selector: (s: AppState) => T): T {
  return useSyncExternalStore(subscribe, () => selector(state));
}

export const project = () => state.history.present;

// ------------------------------------------------------------------ actions

/** Applies a pure project edit as one undo step (or merges it into the running step for the
 * same coalesce key, e.g. while dragging). Selection entries that no longer exist are dropped. */
export function apply(edit: (p: Project) => Project, coalesceKey: string | null = null): void {
  const next = edit(state.history.present);
  if (next === state.history.present) return;
  setState({ history: commit(state.history, next, coalesceKey), selection: pruneSelection(state.selection, next) });
}

/** Ends a coalescing run (call on pointer up). */
export function endGesture(): void {
  if (state.history.lastKey !== null) setState({ history: seal(state.history) });
  const h = state.activeLibrary ? state.libraryHistories[state.activeLibrary] : undefined;
  if (h && h.lastKey !== null) setState({ libraryHistories: { ...state.libraryHistories, [state.activeLibrary!]: seal(h) } });
}

export function undo(): void {
  const history = historyUndo(state.history);
  setState({ history, selection: pruneSelection(state.selection, history.present) });
}

export function redo(): void {
  const history = historyRedo(state.history);
  setState({ history, selection: pruneSelection(state.selection, history.present) });
}

function pruneSelection(sel: AppSelection, p: Project): AppSelection {
  const keep = (ids: string[], rec: Record<string, unknown>) => ids.filter((id) => id in rec);
  const next = {
    instances: keep(sel.instances, p.schematic.instances),
    wires: keep(sel.wires, p.schematic.wires),
    labels: keep(sel.labels, p.schematic.labels),
    layoutWires: keep(sel.layoutWires, p.layout.wires),
  };
  const same = (Object.keys(next) as (keyof AppSelection)[]).every((k) => next[k].length === sel[k].length);
  return same ? sel : next;
}

export function select(sel: Partial<AppSelection>): void {
  setState({ selection: { ...emptyAppSelection(), ...sel } });
}

export function clearSelection(): void {
  const s = state.selection;
  if (s.instances.length || s.wires.length || s.labels.length || s.layoutWires.length) setState({ selection: emptyAppSelection() });
}

function baseName(path: string | null): string | null {
  return path ? (path.split(/[\\/]/).pop() ?? path) : null;
}

/** Replaces the document (new / open). Clears undo history. */
export function loadDocument(p: Project, filePath: string | null, fileStamp: FileStamp | null = null): void {
  setState({ history: createHistory(p), savedProject: p, filePath, fileName: baseName(filePath), fileStamp, selection: emptyAppSelection() });
}

export function markSaved(filePath: string | null, fileStamp: FileStamp | null = null, saved: Project = state.history.present): void {
  setState({ savedProject: saved, filePath, fileName: baseName(filePath), fileStamp });
}

export const isDirty = (s: AppState) => s.history.present !== s.savedProject;

/** Untitled, unchanged and without parts: opening a file may replace it. */
export const isEmptyDocument = (s: AppState) => !s.filePath && !isDirty(s) && Object.keys(s.history.present.schematic.instances).length === 0;

let noticeId = 0;
export function notify(kind: Notice['kind'], text: string, timeoutMs = kind === 'error' ? 10000 : 5000): void {
  const id = ++noticeId;
  setState({ notices: [...state.notices, { id, kind, text }] });
  if (timeoutMs > 0) setTimeout(() => dismissNotice(id), timeoutMs);
}

export function dismissNotice(id: number): void {
  setState({ notices: state.notices.filter((n) => n.id !== id) });
}

export function setView(view: View): void {
  setState({ view });
}

// ------------------------------------------------------------------ libraries

/** Libraries whose items can be used: loaded, and with a name no earlier library has. */
export function usableLibraries(libs: LibraryInfo[]): { info: LibraryInfo; named: NamedLibrary }[] {
  const loaded = libs.filter((l) => l.enabled && !l.error && l.meta);
  const dup = duplicateNames(loaded.map((l) => ({ name: l.meta!.name })));
  return loaded.filter((_, i) => !dup.has(i)).map((info) => ({ info, named: { uuid: info.meta!.id, name: info.meta!.name, items: info.items } }));
}

/** Loaded libraries whose name is taken by an earlier one (not used until renamed). */
export function shadowedLibraries(libs: LibraryInfo[]): Set<string> {
  const loaded = libs.filter((l) => l.enabled && !l.error && l.meta);
  const dup = duplicateNames(loaded.map((l) => ({ name: l.meta!.name })));
  return new Set(loaded.filter((_, i) => dup.has(i)).map((l) => l.handle));
}

export function builtinLibraryInfo(s: AppState = state): LibraryInfo | undefined {
  return s.libraries.find((l) => l.scope === 'builtin');
}

export function builtinNamed(s: AppState = state): NamedLibrary | undefined {
  const b = builtinLibraryInfo(s);
  return b?.meta ? { uuid: b.meta.id, name: b.meta.name, items: b.items } : undefined;
}

/** Content hash of a library model file (for out-of-date checks). */
export function fileModelHash(library: string, path: string): string | undefined {
  return state.libraries.find((l) => l.meta?.id === library)?.modelHashes[path];
}

/** Replaces the list of libraries (from the shell) and rebuilds the combined library. */
export function setLibraries(libraries: LibraryInfo[]): void {
  const handles = new Set(libraries.map((l) => l.handle));
  const libraryHistories: Record<string, History<LibrarySet>> = {};
  for (const l of libraries) {
    const h = state.libraryHistories[l.handle];
    // a reloaded library starts a new history (its files may have changed in any way)
    if (h && h.present === l.items) libraryHistories[l.handle] = h;
  }
  let activeLibrary = state.activeLibrary && handles.has(state.activeLibrary) ? state.activeLibrary : null;
  activeLibrary ??= (libraries.find((l) => !l.readOnly && l.enabled && !l.error) ?? libraries[0])?.handle ?? null;
  setState({
    libraries,
    libraryHistories,
    activeLibrary,
    library: combineLibraries(usableLibraries(libraries).map((u) => u.named)),
    libraryConflicts: state.libraryConflicts.filter((c) => handles.has(c.handle)),
  });
}

/** Updates one library's info (items, models, ...) and the combined library. */
export function updateLibrary(handle: string, patch: (l: LibraryInfo) => LibraryInfo, histories = state.libraryHistories): void {
  const libraries = state.libraries.map((l) => (l.handle === handle ? patch(l) : l));
  const itemsChanged = libraries.some((l, i) => l.items !== state.libraries[i]!.items);
  setState({ libraries, libraryHistories: histories, ...(itemsChanged && { library: combineLibraries(usableLibraries(libraries).map((u) => u.named)) }) });
}

export function setActiveLibrary(handle: string): void {
  setState({ activeLibrary: handle });
}

export function activeLibraryInfo(s: AppState = state): LibraryInfo | undefined {
  return s.libraries.find((l) => l.handle === s.activeLibrary);
}

/** Sends the item changes between two versions of a library to the shell, which writes them. */
type LibraryWriter = (handle: string, changes: ReturnType<typeof diffLibrary>) => void;
let writer: LibraryWriter = () => undefined;
export function setLibraryWriter(w: LibraryWriter): void {
  writer = w;
}

function setItems(handle: string, before: LibrarySet, next: LibrarySet, history: History<LibrarySet>): void {
  updateLibrary(handle, (l) => ({ ...l, items: next }), { ...state.libraryHistories, [handle]: history });
  writer(handle, diffLibrary(before, next));
}

/** Applies an edit to a library (the active one unless given) as one undo step. Read-only
 * libraries (the built-in one) are not changed. */
export function applyLibrary(edit: (l: LibrarySet) => LibrarySet, coalesceKey: string | null = null, handle = state.activeLibrary): void {
  const info = state.libraries.find((l) => l.handle === handle);
  if (!info || !handle) return;
  if (info.readOnly) {
    notify('warning', `The library "${info.meta?.name ?? info.path}" is read-only. Use "Duplicate into…" to change a copy.`);
    return;
  }
  const before = info.items;
  const next = edit(before);
  if (next === before) return;
  const history = commit(state.libraryHistories[handle] ?? createHistory(before), next, coalesceKey);
  setItems(handle, before, next, history);
}

export function undoLibrary(handle = state.activeLibrary): void {
  const h = handle ? state.libraryHistories[handle] : undefined;
  const info = state.libraries.find((l) => l.handle === handle);
  if (!h || !info || !h.past.length) return;
  const history = historyUndo(h);
  setItems(handle!, info.items, history.present, history);
}

export function redoLibrary(handle = state.activeLibrary): void {
  const h = handle ? state.libraryHistories[handle] : undefined;
  const info = state.libraries.find((l) => l.handle === handle);
  if (!h || !info || !h.future.length) return;
  const history = historyRedo(h);
  setItems(handle!, info.items, history.present, history);
}

/** An item was changed elsewhere (another window, or on disk). Undo steps must not bring back
 * an older version of it, so the item is replaced in every snapshot of the library's history. */
export function rebaseHistory(h: History<LibrarySet>, kind: LibraryKind, id: string, item: LibraryItem | null): History<LibrarySet> {
  const fix = (set: LibrarySet): LibrarySet => {
    const items = set[kind] as Record<string, LibraryItem>;
    if (item === null ? !(id in items) : items[id] === item) return set;
    const next = { ...items };
    if (item === null) delete next[id];
    else next[id] = item;
    return { ...set, [kind]: next };
  };
  const dedupe = (list: LibrarySet[]) => list.filter((s, i) => i === 0 || s !== list[i - 1]);
  return { ...h, past: dedupe(h.past.map(fix)), present: fix(h.present), future: dedupe(h.future.map(fix)), lastKey: null };
}

export function resetForTests(): void {
  state = initialState();
  for (const l of listeners) l();
}
