/** Several libraries at once: references between them (`libraryName:ID`), the combined view used
 * to place parts, and the origin of items embedded in projects. */
import { LIBRARY_KINDS, type FootprintDef, type LibraryItem, type LibraryKind, type LibrarySet, type Origin, type PartDef } from './model';

/** A loaded library as the core sees it. */
export interface NamedLibrary {
  /** UUID from library.json; stays the same when the library is renamed or moved */
  uuid: string;
  /** unique among the loaded libraries, used in `name:ID` references */
  name: string;
  items: LibrarySet;
}

export function splitRef(ref: string): { library: string | null; id: string } {
  const i = ref.indexOf(':');
  return i < 0 ? { library: null, id: ref } : { library: ref.slice(0, i), id: ref.slice(i + 1) };
}

export function qualifiedRef(libraryName: string, id: string): string {
  return `${libraryName}:${id}`;
}

/** The library and ID a reference in library `from` points to, or null when unresolved. */
export function resolveRef(libs: readonly NamedLibrary[], from: NamedLibrary, kind: LibraryKind, ref: string): { library: NamedLibrary; id: string } | null {
  const { library, id } = splitRef(ref);
  const lib = library === null ? from : libs.find((l) => l.name === library);
  if (!lib || !(id in lib.items[kind])) return null;
  return { library: lib, id };
}

/** Everything an item of `lib` can reference: its own items under their plain IDs, and every
 * library's items (its own included) as `name:ID`. Editors validate against this. */
export function scopeFor(libs: readonly NamedLibrary[], lib: NamedLibrary): LibrarySet {
  const scope: LibrarySet = { symbols: {}, footprints: {}, parts: {} };
  for (const kind of LIBRARY_KINDS) {
    const target = scope[kind] as Record<string, LibraryItem>;
    for (const other of libs) {
      for (const [id, item] of Object.entries(other.items[kind])) target[qualifiedRef(other.name, id)] = item;
    }
    Object.assign(target, lib.items[kind]);
  }
  return scope;
}

/** Rewrites the references of a part copied from library `from` into library `to`. */
export function retargetPart(part: PartDef, libs: readonly NamedLibrary[], from: NamedLibrary, to: NamedLibrary): PartDef {
  const map = (kind: LibraryKind, ref: string) => {
    const r = resolveRef(libs, from, kind, ref);
    if (!r) return ref;
    return r.library.uuid === to.uuid ? r.id : qualifiedRef(r.library.name, r.id);
  };
  return { ...part, symbolId: map('symbols', part.symbolId), variants: part.variants.map((v) => ({ ...v, footprintId: map('footprints', v.footprintId) })) };
}

/** Rewrites `oldName:ID` references to `newName:ID` (after a library was renamed). */
export function renameLibraryRefs(items: LibrarySet, oldName: string, newName: string): LibrarySet {
  const map = (ref: string) => {
    const { library, id } = splitRef(ref);
    return library === oldName ? qualifiedRef(newName, id) : ref;
  };
  let changed = false;
  const parts: LibrarySet['parts'] = {};
  for (const [id, part] of Object.entries(items.parts)) {
    const next = { ...part, symbolId: map(part.symbolId), variants: part.variants.map((v) => ({ ...v, footprintId: map(v.footprintId) })) };
    const same = next.symbolId === part.symbolId && next.variants.every((v, i) => v.footprintId === part.variants[i]!.footprintId);
    parts[id] = same ? part : next;
    if (!same) changed = true;
  }
  return changed ? { ...items, parts } : items;
}

export function sameOrigin(a: Origin | undefined, b: Origin | undefined): boolean {
  return !!a && !!b && a.library === b.library && a.id === b.id;
}

/** Key of the item with the given origin, or null. */
export function findByOrigin(items: Record<string, { origin?: Origin | undefined }>, origin: Origin | undefined): string | null {
  if (!origin) return null;
  for (const [key, item] of Object.entries(items)) if (sameOrigin(item.origin, origin)) return key;
  return null;
}

/** All libraries as one library set for placing parts: plain IDs where they are unique,
 * `name:ID` where several libraries use the same ID. Every item carries its origin, part
 * references point at the combined keys and file models name their library. */
export function combineLibraries(libs: readonly NamedLibrary[]): LibrarySet {
  const counts: Record<LibraryKind, Map<string, number>> = { symbols: new Map(), footprints: new Map(), parts: new Map() };
  for (const lib of libs) for (const kind of LIBRARY_KINDS) for (const id of Object.keys(lib.items[kind])) counts[kind].set(id, (counts[kind].get(id) ?? 0) + 1);
  const keyOf = (lib: NamedLibrary, kind: LibraryKind, id: string) => ((counts[kind].get(id) ?? 0) > 1 ? qualifiedRef(lib.name, id) : id);

  const combined: LibrarySet = { symbols: {}, footprints: {}, parts: {} };
  for (const lib of libs) {
    const origin = (id: string): Origin => ({ library: lib.uuid, libraryName: lib.name, id });
    for (const [id, symbol] of Object.entries(lib.items.symbols)) {
      const key = keyOf(lib, 'symbols', id);
      combined.symbols[key] = { ...symbol, id: key, origin: origin(id) };
    }
    for (const [id, fp] of Object.entries(lib.items.footprints)) {
      const key = keyOf(lib, 'footprints', id);
      const model: FootprintDef['model'] = fp.model.kind === 'file' ? { ...fp.model, library: fp.model.library ?? lib.uuid } : fp.model;
      combined.footprints[key] = { ...fp, id: key, model, origin: origin(id) };
    }
    for (const [id, part] of Object.entries(lib.items.parts)) {
      const key = keyOf(lib, 'parts', id);
      const ref = (kind: LibraryKind, r: string) => {
        const target = resolveRef(libs, lib, kind, r);
        return target ? keyOf(target.library, kind, target.id) : r;
      };
      combined.parts[key] = {
        ...part,
        id: key,
        symbolId: ref('symbols', part.symbolId),
        variants: part.variants.map((v) => ({ ...v, footprintId: ref('footprints', v.footprintId) })),
        origin: origin(id),
      };
    }
  }
  return combined;
}

/** Libraries whose name is already used by an earlier library in the list; they cannot be
 * referenced unambiguously and are left out until renamed. */
export function duplicateNames(libs: readonly { name: string }[]): Set<number> {
  const seen = new Set<string>();
  const dup = new Set<number>();
  libs.forEach((l, i) => {
    if (seen.has(l.name)) dup.add(i);
    seen.add(l.name);
  });
  return dup;
}
