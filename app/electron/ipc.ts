/** Contract between the main process and the renderer: channel names, payload schemas (checked
 * in the main process) and the API the preload script exposes as `window.ffp`. The renderer
 * imports types only. */
import { z } from 'zod';
import type { ItemError } from '../src/core/libraryFolder';
import type { EmbeddedModel, LibraryItem, LibraryKind, LibraryMeta, LibrarySet } from '../src/core/model';

// ------------------------------------------------------------------ data

export type LibraryScope = 'builtin' | 'global' | 'project';

/** A library as one window sees it. */
export interface LibraryInfo {
  /** runtime handle: used in IPC calls and lib://<handle>/ URLs, not stored anywhere */
  handle: string;
  /** absolute folder path */
  path: string;
  scope: LibraryScope;
  readOnly: boolean;
  /** disabled global libraries are listed but not loaded */
  enabled: boolean;
  meta: LibraryMeta | null;
  /** why the library could not be loaded (missing folder, broken library.json) */
  error: string | null;
  items: LibrarySet;
  itemErrors: ItemError[];
  warnings: string[];
  /** model paths without extension, e.g. models/RES0603 */
  models: string[];
  /** model path -> content hash (see modelHash); filled in after loading */
  modelHashes: Record<string, string>;
}

export type LibraryEvent =
  /** the list of libraries or a whole library changed: replace everything */
  | { type: 'list'; libraries: LibraryInfo[] }
  /** single items changed (another window, or a file changed on disk) */
  | { type: 'items'; handle: string; external: boolean; changes: LibraryItemChange[] }
  | { type: 'models'; handle: string; models: string[]; modelHashes: Record<string, string>; changed: string[] };

export interface LibraryItemChange {
  kind: LibraryKind;
  id: string;
  /** null: deleted (or unreadable, see error) */
  item: LibraryItem | null;
  error: ItemError | null;
  /** changed on disk while an edit of this window was still waiting to be written; the edit is
   * held until resolveConflict() */
  conflict: boolean;
}

export interface GlobalLibraryEntry {
  path: string;
  enabled: boolean;
}

export interface SettingsFile {
  /** renderer settings (keys, step sizes, SpaceMouse), merged over defaults by the renderer */
  settings: unknown;
  libraries: GlobalLibraryEntry[];
  recentFiles: string[];
  watchLibraries: boolean;
  /** Open… while the window has a project: open in a new window (true) or replace (false) */
  openInNewWindow: boolean;
  /** size and position of the last window */
  window?: WindowState;
}

export interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized: boolean;
}

export interface AppInfo {
  version: string;
  platform: string;
  dataDir: string;
  /** the folder next to the executable was not writable, the user profile is used instead */
  dataDirFallback: boolean;
  isPackaged: boolean;
}

export interface OpenedFile {
  path: string;
  text: string;
}

/** What a new window shows first. */
export type InitialDocument =
  | { kind: 'empty' }
  | { kind: 'file'; path: string; text: string }
  | { kind: 'recovery'; path: string | null; text: string; savedAt: number };

export interface FileStamp {
  mtimeMs: number;
  size: number;
}

export interface MessageBoxOptions {
  message: string;
  detail?: string;
  buttons: string[];
  type?: 'none' | 'info' | 'error' | 'question' | 'warning';
  cancelId?: number;
  defaultId?: number;
}

// ------------------------------------------------------------------ API exposed as window.ffp

export interface FfpApi {
  app: {
    info(): Promise<AppInfo>;
    /** the document this window was opened for (file, recovered work or nothing) */
    initialDocument(): Promise<InitialDocument>;
  };
  settings: {
    get(): Promise<SettingsFile>;
    update(patch: Partial<SettingsFile>): Promise<SettingsFile>;
    onChanged(cb: (s: SettingsFile) => void): () => void;
  };
  libraries: {
    list(): Promise<LibraryInfo[]>;
    onEvent(cb: (e: LibraryEvent) => void): () => void;
    write(handle: string, kind: LibraryKind, id: string, item: LibraryItem): Promise<void>;
    remove(handle: string, kind: LibraryKind, id: string): Promise<void>;
    resolveConflict(handle: string, kind: LibraryKind, id: string, keep: 'disk' | 'mine'): Promise<void>;
    /** writes pending edits to disk now */
    flush(): Promise<void>;
    reload(): Promise<void>;
    /** adds an existing library folder (folder dialog) to the global list */
    addExisting(): Promise<string | null>;
    /** creates a library folder (folder dialog for the location) and adds it to the global list */
    create(name: string): Promise<string | null>;
    removeFromList(path: string): Promise<void>;
    setGlobalList(entries: GlobalLibraryEntry[]): Promise<void>;
    rename(handle: string, name: string): Promise<void>;
    /** asks for an OBJ file (+ MTL next to it) and copies it into the library's models/ */
    importModel(handle: string): Promise<string | null>;
    /** copies a model of one library into another; returns the new path */
    copyModel(fromHandle: string, path: string, toHandle: string, toPath?: string): Promise<string>;
    writeModel(handle: string, path: string, model: EmbeddedModel): Promise<string>;
    readModel(handle: string, path: string): Promise<EmbeddedModel | null>;
    /** this window's project libraries, relative to its project file */
    setProjectLibraries(paths: string[]): Promise<void>;
    /** asks for a folder and returns it relative to the project file */
    pickProjectLibrary(): Promise<string | null>;
    /** shows the folder in the file manager */
    reveal(handle: string): Promise<void>;
  };
  project: {
    /** open dialog */
    open(): Promise<OpenedFile | null>;
    /** a recent file or a dropped file */
    openPath(path: string): Promise<OpenedFile>;
    /** writes to `path` (a path this window opened or saved) or asks for one (Save as) */
    save(text: string, path: string | null, suggestedName: string): Promise<string | null>;
    example(): Promise<OpenedFile>;
    stat(path: string): Promise<FileStamp | null>;
    /** OBJ export: save dialog for the .obj, the .mtl goes next to it */
    exportObj(suggestedName: string, obj: string, mtl: string): Promise<string | null>;
    writeRecovery(text: string, path: string | null): Promise<void>;
    clearRecovery(): Promise<void>;
  };
  window: {
    /** tells the main process the open document (title, close handling, open-file routing) */
    setDocument(doc: { path: string | null; dirty: boolean; empty: boolean; title: string }): void;
    /** opens a new window, optionally for a file */
    open(path?: string): Promise<void>;
    /** routes a file to the window that has it open, a new window, or this one (returns true
     * when this window should open it) */
    routeOpen(path: string): Promise<boolean>;
    messageBox(opts: MessageBoxOptions): Promise<number>;
    /** the main process asks to save before closing; call closeAfterSave when done */
    onSaveBeforeClose(cb: () => void): () => void;
    closeAfterSave(saved: boolean): void;
    /** a file should be opened in this window (second launch, drop on another window) */
    onOpenFile(cb: (file: OpenedFile) => void): () => void;
    /** file path of a dropped File object */
    pathForFile(file: File): string;
  };
}

// ------------------------------------------------------------------ payload schemas

export { CH } from './channels';

const kind = z.enum(['symbols', 'footprints', 'parts']);
const handle = z.string().min(1).max(64);
const relPath = z.string().min(1).max(512);
const text = z.string().max(256 * 1024 * 1024);

export const schemas = {
  settingsPatch: z
    .object({
      settings: z.unknown(),
      libraries: z.array(z.object({ path: z.string().min(1), enabled: z.boolean() })),
      recentFiles: z.array(z.string()),
      watchLibraries: z.boolean(),
      openInNewWindow: z.boolean(),
    })
    .partial(),
  libWrite: z.tuple([handle, kind, z.string().min(1), z.unknown()]),
  libRemove: z.tuple([handle, kind, z.string().min(1)]),
  libResolveConflict: z.tuple([handle, kind, z.string().min(1), z.enum(['disk', 'mine'])]),
  libCreate: z.tuple([z.string().min(1).max(100)]),
  libPath: z.tuple([z.string().min(1)]),
  libSetGlobal: z.tuple([z.array(z.object({ path: z.string().min(1), enabled: z.boolean() }))]),
  libRename: z.tuple([handle, z.string().min(1).max(100)]),
  handleOnly: z.tuple([handle]),
  libCopyModel: z.tuple([handle, relPath, handle, relPath.optional()]),
  libWriteModel: z.tuple([handle, relPath, z.object({ obj: text, mtl: text.nullable() })]),
  libReadModel: z.tuple([handle, relPath]),
  libSetProject: z.tuple([z.array(z.string().min(1).max(1024))]),
  projOpenPath: z.tuple([z.string().min(1)]),
  projSave: z.tuple([text, z.string().nullable(), z.string().max(255)]),
  projExportObj: z.tuple([z.string().max(255), text, text]),
  recoveryWrite: z.tuple([text, z.string().nullable()]),
  winSetDocument: z.tuple([z.object({ path: z.string().nullable(), dirty: z.boolean(), empty: z.boolean(), title: z.string().max(300) })]),
  winOpen: z.tuple([z.string().optional()]),
  winMessageBox: z.tuple([
    z.object({
      message: z.string(),
      detail: z.string().optional(),
      buttons: z.array(z.string()).min(1).max(5),
      type: z.enum(['none', 'info', 'error', 'question', 'warning']).optional(),
      cancelId: z.number().int().optional(),
      defaultId: z.number().int().optional(),
    }),
  ]),
  winCloseAfterSave: z.tuple([z.boolean()]),
};
