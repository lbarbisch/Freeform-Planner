/** Source of truth for library folders on disk. Loads the built-in, global and project
 * libraries, writes edits immediately (debounced per item, atomic), watches folders for external
 * changes and tells every window that shows a library what changed. */
import { randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import {
  LibraryFolderError,
  itemPath,
  newLibraryMeta,
  parseItem,
  parseItemPath,
  parseLibraryMeta,
  serializeItem,
  serializeLibraryMeta,
  validateItemId,
  LIBRARY_META_FILE,
  type ItemError,
} from '../../src/core/libraryFolder';
import { emptyLibrarySet, type EmbeddedModel, type LibraryItem, type LibraryKind } from '../../src/core/model';
import type { GlobalLibraryEntry, LibraryEvent, LibraryInfo, LibraryScope } from '../ipc';
import { atomicWrite, contentHash } from './atomicWrite';
import { hashModel, loadLibraryFolder, modelFile, modelHashes, readModel } from './libraryFs';

export const WRITE_DELAY_MS = 300;
const WATCH_DELAY_MS = 150;

type PendingOp = { type: 'write'; text: string } | { type: 'delete' };

interface Lib {
  handle: string;
  root: string;
  builtin: boolean;
  /** listed in the global library list (settings) */
  global: boolean;
  enabled: boolean;
  /** windows that use the library as a project library */
  projectWindows: Set<number>;
  info: LibraryInfo;
  watcher: FSWatcher | null;
  /** lower-case relative path -> hash of what this service wrote last ('' = deleted) */
  written: Map<string, string>;
  pending: Map<string, { timer: NodeJS.Timeout; op: PendingOp; rel: string }>;
  watchTimers: Map<string, NodeJS.Timeout>;
}

export interface LibraryServiceOptions {
  builtinRoot: string;
  /** windows that currently exist */
  windows(): number[];
  send(windowId: number, event: LibraryEvent): void;
  watch: boolean;
}

export class LibraryError extends Error {}

const norm = (p: string) => {
  const r = resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
};

export function folderNameFor(name: string): string {
  // characters Windows does not allow in file names, and control characters
  const safe = [...name].map((c) => (c.charCodeAt(0) < 32 || '<>:"/\\|?*'.includes(c) ? '_' : c)).join('');
  return safe.replace(/_+/g, '_').replace(/[. ]+$/, '').trim() || 'Library';
}

export class LibraryService {
  private libs: Lib[] = [];
  private nextHandle = 1;
  private watching: boolean;
  private writes = new Set<Promise<void>>();
  /** Model hashing started by load(), which reports to the windows when it finishes. */
  private hashing = new Set<Promise<void>>();

  constructor(private opts: LibraryServiceOptions) {
    this.watching = opts.watch;
  }

  // ---------------------------------------------------------------- loading

  async init(globalList: GlobalLibraryEntry[]): Promise<void> {
    const builtin = this.makeLib('builtin', this.opts.builtinRoot, { builtin: true, global: false, enabled: true });
    await this.load(builtin);
    this.libs.push(builtin);
    await this.setGlobalList(globalList, false);
  }

  private makeLib(handle: string, root: string, flags: { builtin: boolean; global: boolean; enabled: boolean }): Lib {
    return {
      handle,
      root: resolve(root),
      ...flags,
      projectWindows: new Set(),
      info: this.emptyInfo(handle, resolve(root), flags.builtin ? 'builtin' : flags.global ? 'global' : 'project', flags.builtin, flags.enabled),
      watcher: null,
      written: new Map(),
      pending: new Map(),
      watchTimers: new Map(),
    };
  }

  private emptyInfo(handle: string, path: string, scope: LibraryScope, readOnly: boolean, enabled: boolean): LibraryInfo {
    return { handle, path, scope, readOnly, enabled, meta: null, error: null, items: emptyLibrarySet(), itemErrors: [], warnings: [], models: [], modelHashes: {} };
  }

  private async load(lib: Lib): Promise<void> {
    const scope: LibraryScope = lib.builtin ? 'builtin' : lib.global ? 'global' : 'project';
    const info = this.emptyInfo(lib.handle, lib.root, scope, lib.builtin, lib.enabled);
    if (lib.enabled) {
      try {
        const parsed = await loadLibraryFolder(lib.root);
        Object.assign(info, { meta: parsed.meta, items: parsed.items, itemErrors: parsed.errors, warnings: parsed.warnings, models: parsed.models });
        info.modelHashes = Object.fromEntries(Object.entries(lib.info.modelHashes).filter(([m]) => parsed.models.includes(m)));
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        info.error = code === 'ENOENT' ? `Not found or not a library folder (no ${LIBRARY_META_FILE}): ${lib.root}` : e instanceof LibraryFolderError ? e.message : String(e);
        info.readOnly = true;
      }
    }
    lib.info = info;
    this.updateWatcher(lib);
    if (lib.enabled && !info.error) {
      const hashing = this.computeHashes(lib, info.models).finally(() => this.hashing.delete(hashing));
      this.hashing.add(hashing);
    }
  }

  private async computeHashes(lib: Lib, models: string[], changed: string[] = []): Promise<void> {
    const hashes = await modelHashes(lib.root, models);
    if (!this.libs.includes(lib)) return;
    lib.info.modelHashes = { ...lib.info.modelHashes, ...hashes };
    for (const m of Object.keys(lib.info.modelHashes)) if (!lib.info.models.includes(m)) delete lib.info.modelHashes[m];
    this.sendToViewers(lib, { type: 'models', handle: lib.handle, models: lib.info.models, modelHashes: lib.info.modelHashes, changed });
  }

  /** Replaces the global list: loads new entries, drops removed ones, keeps the order. */
  async setGlobalList(list: GlobalLibraryEntry[], broadcast = true): Promise<void> {
    const builtin = this.libs.find((l) => l.builtin)!;
    const keep = new Map(this.libs.filter((l) => !l.builtin).map((l) => [norm(l.root), l]));
    const globals: Lib[] = [];
    const seen = new Set<string>();
    for (const entry of list) {
      const key = norm(entry.path);
      if (seen.has(key) || key === norm(builtin.root)) continue;
      seen.add(key);
      let lib = keep.get(key);
      if (lib) {
        const reload = lib.enabled !== entry.enabled;
        lib.global = true;
        lib.enabled = entry.enabled;
        if (reload) await this.load(lib);
        else lib.info = { ...lib.info, scope: 'global', enabled: entry.enabled };
      } else {
        lib = this.makeLib(`lib${this.nextHandle++}`, entry.path, { builtin: false, global: true, enabled: entry.enabled });
        await this.load(lib);
      }
      globals.push(lib);
    }
    // libraries that left the global list stay loaded while a project uses them
    const projectOnly: Lib[] = [];
    for (const lib of this.libs) {
      if (lib.builtin || seen.has(norm(lib.root))) continue;
      if (lib.projectWindows.size) {
        if (lib.global) {
          lib.global = false;
          if (!lib.enabled) {
            lib.enabled = true;
            await this.load(lib);
          } else lib.info = { ...lib.info, scope: 'project' };
        }
        projectOnly.push(lib);
      } else await this.unload(lib);
    }
    this.libs = [builtin, ...globals, ...projectOnly];
    if (broadcast) this.broadcastLists();
  }

  /** The project libraries of one window (absolute paths). */
  async setProjectLibraries(windowId: number, paths: string[]): Promise<void> {
    const wanted = new Set(paths.map(norm));
    for (const lib of [...this.libs]) {
      if (lib.projectWindows.has(windowId) && !wanted.has(norm(lib.root))) {
        lib.projectWindows.delete(windowId);
        if (!lib.global && !lib.builtin && !lib.projectWindows.size) {
          await this.unload(lib);
          this.libs = this.libs.filter((l) => l !== lib);
        }
      }
    }
    for (const p of paths) {
      let lib = this.libs.find((l) => norm(l.root) === norm(p));
      if (!lib) {
        lib = this.makeLib(`lib${this.nextHandle++}`, p, { builtin: false, global: false, enabled: true });
        await this.load(lib);
        this.libs.push(lib);
      } else if (!lib.enabled) {
        // a disabled global library is still needed by this project
        lib.enabled = true;
        await this.load(lib);
      }
      lib.projectWindows.add(windowId);
    }
    this.broadcastLists();
  }

  async releaseWindow(windowId: number): Promise<void> {
    if (this.libs.some((l) => l.projectWindows.has(windowId))) await this.setProjectLibraries(windowId, []);
  }

  private async unload(lib: Lib): Promise<void> {
    await this.flushLib(lib);
    lib.watcher?.close();
    lib.watcher = null;
    for (const t of lib.watchTimers.values()) clearTimeout(t);
    lib.watchTimers.clear();
  }

  /** Re-reads every library from disk. */
  async reload(): Promise<void> {
    await this.flush();
    for (const lib of this.libs) await this.load(lib);
    this.broadcastLists();
  }

  private visibleTo(lib: Lib, windowId: number): boolean {
    if (lib.builtin || (lib.global && lib.enabled)) return true;
    if (lib.global && !lib.enabled && !lib.projectWindows.size) return true;
    return lib.projectWindows.has(windowId);
  }

  listFor(windowId: number): LibraryInfo[] {
    return this.libs
      .filter((l) => this.visibleTo(l, windowId))
      .map((l) => (l.global || l.builtin ? l.info : { ...l.info, scope: 'project' as const }));
  }

  private broadcastLists(): void {
    for (const w of this.opts.windows()) this.opts.send(w, { type: 'list', libraries: this.listFor(w) });
  }

  private sendToViewers(lib: Lib, event: LibraryEvent, exceptWindow?: number): void {
    for (const w of this.opts.windows()) if (w !== exceptWindow && this.visibleTo(lib, w)) this.opts.send(w, event);
  }

  get(handle: string): Lib | undefined {
    return this.libs.find((l) => l.handle === handle);
  }

  /** Library with the given UUID (lib:// URLs and model reads also accept UUIDs). */
  byUuid(uuid: string): Lib | undefined {
    return this.libs.find((l) => l.info.meta?.id === uuid);
  }

  rootOf(handleOrUuid: string): string | null {
    const lib = this.get(handleOrUuid) ?? this.byUuid(handleOrUuid);
    return lib && !lib.info.error ? lib.root : null;
  }

  private writable(handle: string): Lib {
    const lib = this.get(handle);
    if (!lib) throw new LibraryError(`Unknown library ${handle}`);
    if (lib.info.readOnly || lib.info.error || !lib.enabled) throw new LibraryError(`The library "${lib.info.meta?.name ?? lib.root}" is read-only.`);
    return lib;
  }

  // ---------------------------------------------------------------- editing

  /** Stores an item: the file is written after a short delay (later edits of the same item
   * replace earlier ones), other windows are told right away. */
  write(windowId: number, handle: string, kind: LibraryKind, id: string, data: unknown): void {
    const lib = this.writable(handle);
    const items = lib.info.items[kind] as Record<string, LibraryItem>;
    const idError = validateItemId(id, Object.keys(items), id);
    if (idError) throw new LibraryError(idError);
    let text: string;
    try {
      text = serializeItem(kind, { ...(data as LibraryItem), id });
    } catch (e) {
      throw new LibraryError(`Invalid ${kind.slice(0, -1)} ${id}: ${(e as Error).message}`);
    }
    const { item } = parseItem(kind, id, text);
    items[id] = item;
    lib.info.itemErrors = lib.info.itemErrors.filter((e) => !(e.kind === kind && e.id === id));
    this.schedule(lib, itemPath(kind, id), { type: 'write', text });
    this.sendToViewers(lib, { type: 'items', handle, external: false, changes: [{ kind, id, item, error: null, conflict: false }] }, windowId);
  }

  remove(windowId: number, handle: string, kind: LibraryKind, id: string): void {
    const lib = this.writable(handle);
    delete (lib.info.items[kind] as Record<string, LibraryItem>)[id];
    lib.info.itemErrors = lib.info.itemErrors.filter((e) => !(e.kind === kind && e.id === id));
    this.schedule(lib, itemPath(kind, id), { type: 'delete' });
    this.sendToViewers(lib, { type: 'items', handle, external: false, changes: [{ kind, id, item: null, error: null, conflict: false }] }, windowId);
  }

  private schedule(lib: Lib, rel: string, op: PendingOp): void {
    const key = rel.toLowerCase();
    const prev = lib.pending.get(key);
    if (prev) clearTimeout(prev.timer);
    const timer = setTimeout(() => void this.run(lib, key), WRITE_DELAY_MS);
    lib.pending.set(key, { timer, op, rel });
  }

  private run(lib: Lib, key: string): Promise<void> {
    const p = lib.pending.get(key);
    if (!p) return Promise.resolve();
    clearTimeout(p.timer);
    lib.pending.delete(key);
    const task = this.execute(lib, p.rel, p.op).catch((e) => {
      console.error(`[library] ${p.rel}:`, e);
      this.sendToViewers(lib, {
        type: 'items',
        handle: lib.handle,
        external: true,
        changes: [{ ...parseItemPath(p.rel)!, item: null, error: { ...parseItemPath(p.rel)!, file: p.rel, message: `could not be saved: ${(e as Error).message}` }, conflict: false }],
      });
    });
    this.writes.add(task);
    void task.finally(() => this.writes.delete(task));
    return task;
  }

  private async execute(lib: Lib, rel: string, op: PendingOp): Promise<void> {
    const abs = join(lib.root, rel);
    // a file whose name differs only in case is the same item (case-insensitive file systems)
    const dir = dirname(abs);
    const others = await readdir(dir).catch(() => [] as string[]);
    const stale = others.filter((n) => n.toLowerCase() === basename(abs).toLowerCase() && n !== basename(abs));
    for (const n of stale) await rm(join(dir, n), { force: true });
    if (op.type === 'write') {
      lib.written.set(rel.toLowerCase(), contentHash(op.text));
      await atomicWrite(abs, op.text);
    } else {
      lib.written.set(rel.toLowerCase(), '');
      await rm(abs, { force: true });
    }
  }

  private async flushLib(lib: Lib): Promise<void> {
    await Promise.all([...lib.pending.keys()].map((k) => this.run(lib, k)));
  }

  /** Resolves once the model hashing started by loading has finished and been reported. */
  async idle(): Promise<void> {
    while (this.hashing.size) await Promise.allSettled([...this.hashing]);
  }

  /** Writes everything that is still waiting. */
  async flush(): Promise<void> {
    await Promise.all(this.libs.map((l) => this.flushLib(l)));
    await Promise.all([...this.writes]);
  }

  async rename(handle: string, name: string): Promise<void> {
    const lib = this.writable(handle);
    if (!lib.info.meta) return;
    const meta = { ...lib.info.meta, name };
    const text = serializeLibraryMeta(meta);
    lib.written.set(LIBRARY_META_FILE, contentHash(text));
    await atomicWrite(join(lib.root, LIBRARY_META_FILE), text);
    lib.info = { ...lib.info, meta };
    this.broadcastLists();
  }

  /** Creates a library folder `<parent>/<name>` (numbered when it exists) and returns its path.
   * With `inPlace`, `parent` itself becomes the library (it must not be one already). */
  static async createFolder(parent: string, name: string, inPlace = false): Promise<string> {
    let root = inPlace ? parent : join(parent, folderNameFor(name));
    if (inPlace) {
      if (await stat(join(root, LIBRARY_META_FILE)).then(() => true, () => false)) throw new LibraryError(`${root} is already a library.`);
    } else for (let n = 2; await stat(root).then(() => true, () => false); n++) root = join(parent, `${folderNameFor(name)} ${n}`);
    for (const sub of ['symbols', 'footprints', 'parts', 'models']) await mkdir(join(root, sub), { recursive: true });
    await atomicWrite(join(root, LIBRARY_META_FILE), serializeLibraryMeta(newLibraryMeta(randomUUID(), name)));
    return root;
  }

  /** Checks that a folder is a library folder (for adding existing libraries). */
  static async check(root: string): Promise<string | null> {
    try {
      parseLibraryMeta(await readFile(join(root, LIBRARY_META_FILE), 'utf-8'));
      return null;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT' ? `${root} is not a library folder (it has no ${LIBRARY_META_FILE}).` : (e as Error).message;
    }
  }

  // ---------------------------------------------------------------- models

  async readModel(handleOrUuid: string, path: string): Promise<EmbeddedModel | null> {
    const root = this.rootOf(handleOrUuid);
    return root ? readModel(root, path) : null;
  }

  /** Writes a model into a library. An existing model with the same content is reused; a
   * different one keeps its path and the new model gets a numbered one. */
  async writeModel(handle: string, path: string, model: EmbeddedModel): Promise<string> {
    const lib = this.writable(handle);
    const base = path.replace(/\\/g, '/').replace(/\.obj$/i, '');
    let target = base;
    for (let n = 2; ; n++) {
      const objFile = modelFile(lib.root, target, 'obj');
      if (!objFile) throw new LibraryError(`Invalid model path ${path}`);
      const existing = await readModel(lib.root, target);
      if (!existing) break;
      if (hashModel(existing) === hashModel(model)) return target;
      target = `${base}_${n}`;
    }
    const objFile = modelFile(lib.root, target, 'obj')!;
    const mtlFile = modelFile(lib.root, target, 'mtl')!;
    lib.written.set(`${target}.obj`.toLowerCase(), contentHash(model.obj));
    await atomicWrite(objFile, model.obj);
    if (model.mtl !== null) {
      lib.written.set(`${target}.mtl`.toLowerCase(), contentHash(model.mtl));
      await atomicWrite(mtlFile, model.mtl);
    }
    await this.modelsChanged(lib, [target]);
    return target;
  }

  async copyModel(fromHandle: string, path: string, toHandle: string, toPath?: string): Promise<string> {
    const model = await this.readModel(fromHandle, path);
    if (!model) throw new LibraryError(`Model ${path} not found`);
    return this.writeModel(toHandle, toPath ?? path, model);
  }

  /** Copies an OBJ file (and the MTL file of the same name, if any) into the library. */
  async importModel(handle: string, objFile: string): Promise<string> {
    if (extname(objFile).toLowerCase() !== '.obj') throw new LibraryError('Please choose an .obj file.');
    const obj = await readFile(objFile, 'utf-8');
    const mtl = await readFile(objFile.replace(/\.obj$/i, '.mtl'), 'utf-8').catch(() => null);
    const name = basename(objFile).replace(/\.obj$/i, '').replace(/[^A-Za-z0-9_.+ -]+/g, '_');
    return this.writeModel(handle, `models/${name}`, { obj, mtl });
  }

  private async modelsChanged(lib: Lib, changed: string[]): Promise<void> {
    const entries = (await readdir(join(lib.root, 'models'), { recursive: true }).catch(() => [])) as string[];
    lib.info.models = [...new Set(entries.filter((f) => /\.obj$/i.test(f)).map((f) => `models/${f.replace(/\\/g, '/').slice(0, -4)}`))].sort();
    for (const m of changed) delete lib.info.modelHashes[m];
    await this.computeHashes(lib, changed.filter((m) => lib.info.models.includes(m)), changed);
  }

  // ---------------------------------------------------------------- watching

  setWatch(on: boolean): void {
    this.watching = on;
    for (const lib of this.libs) this.updateWatcher(lib);
  }

  private updateWatcher(lib: Lib): void {
    const want = this.watching && lib.enabled && !lib.info.error && !lib.builtin;
    if (!want) {
      lib.watcher?.close();
      lib.watcher = null;
      return;
    }
    if (lib.watcher) return;
    try {
      lib.watcher = watch(lib.root, { recursive: true }, (_event, filename) => {
        if (!filename) return;
        const rel = filename.toString().replace(/\\/g, '/');
        const key = rel.toLowerCase();
        clearTimeout(lib.watchTimers.get(key));
        lib.watchTimers.set(
          key,
          setTimeout(() => {
            lib.watchTimers.delete(key);
            void this.onDiskChange(lib, rel);
          }, WATCH_DELAY_MS),
        );
      });
      lib.watcher.on('error', () => {
        lib.watcher?.close();
        lib.watcher = null;
      });
    } catch (e) {
      console.warn(`[library] cannot watch ${lib.root}:`, e);
    }
  }

  /** A file of a library changed on disk: changes this service made itself are ignored. */
  async onDiskChange(lib: Lib, rel: string): Promise<void> {
    if (!this.libs.includes(lib)) return;
    if (/\.tmp$/i.test(rel)) return;
    const key = rel.toLowerCase();
    let text: string | null;
    try {
      text = await readFile(join(lib.root, rel), 'utf-8');
    } catch {
      text = null;
    }
    const hash = text === null ? '' : contentHash(text);
    if (lib.written.get(key) === hash) return;
    if (key === LIBRARY_META_FILE) {
      await this.load(lib);
      this.broadcastLists();
      return;
    }
    if (/^models\/.+\.(obj|mtl)$/i.test(rel)) {
      await this.modelsChanged(lib, [rel.replace(/\.(obj|mtl)$/i, '')]);
      return;
    }
    const ref = parseItemPath(rel);
    if (!ref) return;
    // the item ID is the file name as it is on disk
    const items = lib.info.items[ref.kind] as Record<string, LibraryItem>;
    const id = text === null ? (Object.keys(items).find((k) => k.toLowerCase() === ref.id.toLowerCase()) ?? ref.id) : ref.id;
    let item: LibraryItem | null = null;
    let error: ItemError | null = null;
    if (text !== null) {
      try {
        item = parseItem(ref.kind, id, text).item;
      } catch (e) {
        error = { kind: ref.kind, id, file: rel, message: (e as Error).message };
      }
    }
    // an edit of this item is still waiting to be written: hold it until the user decides
    const pending = lib.pending.get(itemPath(ref.kind, id).toLowerCase());
    const conflict = !!pending;
    if (pending) clearTimeout(pending.timer);
    if (item) items[id] = item;
    else delete items[id];
    lib.info.itemErrors = [...lib.info.itemErrors.filter((e) => !(e.kind === ref.kind && e.id === id)), ...(error ? [error] : [])];
    this.sendToViewers(lib, { type: 'items', handle: lib.handle, external: true, changes: [{ kind: ref.kind, id, item, error, conflict }] });
  }

  /** After a conflict: keep the version on disk (drop the waiting edit) or write the edit. */
  resolveConflict(windowId: number, handle: string, kind: LibraryKind, id: string, keep: 'disk' | 'mine'): void {
    const lib = this.get(handle);
    const key = itemPath(kind, id).toLowerCase();
    const pending = lib?.pending.get(key);
    if (!lib || !pending) return;
    if (keep === 'disk') {
      lib.pending.delete(key);
      return;
    }
    if (pending.op.type === 'write') {
      (lib.info.items[kind] as Record<string, LibraryItem>)[id] = parseItem(kind, id, pending.op.text).item;
      this.sendToViewers(lib, { type: 'items', handle, external: false, changes: [{ kind, id, item: lib.info.items[kind][id]!, error: null, conflict: false }] }, windowId);
    } else delete (lib.info.items[kind] as Record<string, LibraryItem>)[id];
    void this.run(lib, key);
  }

  dispose(): void {
    for (const lib of this.libs) {
      lib.watcher?.close();
      for (const t of lib.watchTimers.values()) clearTimeout(t);
    }
  }
}
