/** Library folders: one JSON file per item plus OBJ/MTL models.
 *
 *   MyLibrary/
 *     library.json            { kind, formatVersion, id (UUID), name, description }
 *     symbols/RES.json        the file name is the item ID
 *     footprints/RES0603.json
 *     parts/RES.json
 *     models/RES0603.obj      (+ .mtl, subfolders allowed)
 *
 * This module converts between `{ relative path -> text }` maps and library data. It does no
 * I/O, so it is tested without a file system; the desktop shell only reads and writes files. */
import { z } from 'zod';
import {
  footprintDefSchema,
  ITEM_ID_PATTERN,
  LIBRARY_KINDS,
  libraryMetaSchema,
  partDefSchema,
  symbolDefSchema,
  emptyLibrarySet,
  type LibraryItem,
  type LibraryKind,
  type LibraryMeta,
  type LibrarySet,
} from './model';

export const LIBRARY_META_FILE = 'library.json';

const itemSchemas = { symbols: symbolDefSchema, footprints: footprintDefSchema, parts: partDefSchema } as const;

/** A file that could not be used. The item is still listed (with this message) so a broken file
 * never hides the rest of the library. */
export interface ItemError {
  kind: LibraryKind;
  id: string;
  file: string;
  message: string;
}

export interface ParsedLibraryFolder {
  meta: LibraryMeta;
  items: LibrarySet;
  errors: ItemError[];
  /** warnings that do not stop an item from being used (e.g. id field differs from file name) */
  warnings: string[];
  /** model paths without extension, e.g. `models/RES0603` */
  models: string[];
}

export class LibraryFolderError extends Error {}

function issues(error: z.ZodError): string {
  return error.issues
    .slice(0, 3)
    .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
    .join('; ');
}

export function itemPath(kind: LibraryKind, id: string): string {
  return `${kind}/${id}.json`;
}

/** `symbols/RES.json` -> { kind: 'symbols', id: 'RES' }; null for anything else. */
export function parseItemPath(path: string): { kind: LibraryKind; id: string } | null {
  const m = /^(symbols|footprints|parts)\/([^/]+)\.json$/i.exec(path.replace(/\\/g, '/'));
  if (!m) return null;
  const kind = m[1]!.toLowerCase() as LibraryKind;
  return { kind, id: m[2]! };
}

/** `models/sub/X.obj` -> `models/sub/X`; null for other files. */
export function modelPathOf(path: string): string | null {
  const p = path.replace(/\\/g, '/');
  return /^models\/.+\.obj$/i.test(p) ? p.slice(0, -'.obj'.length) : null;
}

const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/** Problem with an item ID, or null. IDs are file names: limited characters, no names Windows
 * reserves, and unique ignoring case (Windows file systems are case-insensitive). */
export function validateItemId(id: string, existing: Iterable<string> = [], ignore?: string): string | null {
  if (!id) return 'The ID is empty.';
  if (!ITEM_ID_PATTERN.test(id)) return `"${id}" may only contain letters, digits and _ . + -`;
  if (RESERVED.test(id.split('.')[0]!)) return `"${id}" is a reserved file name on Windows.`;
  if (id.startsWith('.') || id.endsWith('.')) return 'The ID must not start or end with a dot.';
  const lower = id.toLowerCase();
  for (const other of existing) {
    if (other !== ignore && other.toLowerCase() === lower) return other === id ? `"${id}" already exists.` : `"${id}" differs from "${other}" only in case.`;
  }
  return null;
}

/** Parses the item file of a library folder. Throws LibraryFolderError with a readable message. */
export function parseItem(kind: LibraryKind, id: string, text: string): { item: LibraryItem; warnings: string[] } {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new LibraryFolderError('not valid JSON');
  }
  const warnings: string[] = [];
  if (typeof data === 'object' && data !== null) {
    const stored = (data as { id?: unknown }).id;
    if (stored !== undefined && stored !== id) warnings.push(`${itemPath(kind, id)}: the id field "${String(stored)}" differs from the file name, the file name is used`);
    data = { ...(data as object), id };
  }
  const parsed = itemSchemas[kind].safeParse(data);
  if (!parsed.success) throw new LibraryFolderError(issues(parsed.error));
  const item = stripForLibrary(kind, parsed.data);
  if (kind === 'footprints') {
    const model = (item as { model: { kind: string } }).model.kind;
    if (model === 'embedded' || model === 'model' || model === 'asset') throw new LibraryFolderError(`model kind "${model}" is not allowed in library folders (use "file")`);
  }
  return { item, warnings };
}

export function parseLibraryMeta(text: string): LibraryMeta {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new LibraryFolderError(`${LIBRARY_META_FILE} is not valid JSON`);
  }
  if (typeof data === 'object' && data !== null) {
    const v = (data as { formatVersion?: unknown }).formatVersion;
    if (typeof v === 'number' && v > 2) throw new LibraryFolderError(`This library was saved by a newer version (format ${v}).`);
  }
  const parsed = libraryMetaSchema.safeParse(data);
  if (!parsed.success) throw new LibraryFolderError(`${LIBRARY_META_FILE}: ${issues(parsed.error)}`);
  return parsed.data;
}

/** Builds a library from the files of its folder. Only `library.json` is required; files
 * outside the known folders are ignored. */
export function parseLibraryFolder(files: Record<string, string>, modelFiles: string[] = []): ParsedLibraryFolder {
  const metaText = files[LIBRARY_META_FILE];
  if (metaText === undefined) throw new LibraryFolderError(`${LIBRARY_META_FILE} is missing: not a library folder`);
  const meta = parseLibraryMeta(metaText);
  const items = emptyLibrarySet();
  const errors: ItemError[] = [];
  const warnings: string[] = [];
  const seen = new Map<string, string>();
  for (const path of Object.keys(files).sort()) {
    const ref = parseItemPath(path);
    if (!ref) continue;
    const key = `${ref.kind}/${ref.id.toLowerCase()}`;
    const idError = validateItemId(ref.id);
    if (idError) {
      errors.push({ ...ref, file: path, message: idError });
      continue;
    }
    if (seen.has(key)) {
      errors.push({ ...ref, file: path, message: `same ID as ${seen.get(key)} (IDs must differ in more than case)` });
      continue;
    }
    seen.set(key, path);
    try {
      const r = parseItem(ref.kind, ref.id, files[path]!);
      (items[ref.kind] as Record<string, LibraryItem>)[ref.id] = r.item;
      warnings.push(...r.warnings);
    } catch (e) {
      errors.push({ ...ref, file: path, message: e instanceof LibraryFolderError ? e.message : String(e) });
    }
  }
  const models = [...new Set(modelFiles.map(modelPathOf).filter((p): p is string => p !== null))].sort();
  return { meta, items, errors, warnings, models };
}

/** Removes what only exists in memory (origins, model library links) before an item is stored
 * in a library folder. */
export function stripForLibrary<T extends LibraryItem>(kind: LibraryKind, item: T): T {
  const { origin: _, ...rest } = item as T & { origin?: unknown };
  if (kind === 'footprints') {
    const fp = rest as unknown as { model: { kind: string; library?: string } };
    if (fp.model.kind === 'file' && fp.model.library !== undefined) {
      const { library: __, ...model } = fp.model;
      return { ...rest, model } as unknown as T;
    }
  }
  return rest as T;
}

/** Item file text: keys in schema order, one-space indent (diffs cleanly in git). */
export function serializeItem(kind: LibraryKind, item: LibraryItem): string {
  const data = itemSchemas[kind].parse(stripForLibrary(kind, item));
  return JSON.stringify(data, null, 1) + '\n';
}

export function serializeLibraryMeta(meta: LibraryMeta): string {
  return JSON.stringify(libraryMetaSchema.parse(meta), null, 1) + '\n';
}

export function newLibraryMeta(id: string, name: string, description = ''): LibraryMeta {
  return { kind: 'freeform-planner-library-folder', formatVersion: 2, id, name, description };
}

/** All files of a library (without models): the inverse of parseLibraryFolder. */
export function libraryToFiles(meta: LibraryMeta, items: LibrarySet): Record<string, string> {
  const files: Record<string, string> = { [LIBRARY_META_FILE]: serializeLibraryMeta(meta) };
  for (const kind of LIBRARY_KINDS) {
    for (const [id, item] of Object.entries(items[kind])) files[itemPath(kind, id)] = serializeItem(kind, item);
  }
  return files;
}

/** Item changes between two versions of a library, compared by reference (edits replace the
 * changed items only). `item` is null for deleted items. */
export function diffLibrary(before: LibrarySet, after: LibrarySet): { kind: LibraryKind; id: string; item: LibraryItem | null }[] {
  const changes: { kind: LibraryKind; id: string; item: LibraryItem | null }[] = [];
  for (const kind of LIBRARY_KINDS) {
    const a = before[kind] as Record<string, LibraryItem>;
    const b = after[kind] as Record<string, LibraryItem>;
    if (a === b) continue;
    for (const id of Object.keys(a)) if (!(id in b)) changes.push({ kind, id, item: null });
    for (const [id, item] of Object.entries(b)) if (a[id] !== item) changes.push({ kind, id, item });
  }
  return changes;
}
