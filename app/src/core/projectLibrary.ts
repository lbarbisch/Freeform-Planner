/** Library items embedded in a project: model storage (content-addressed in files), comparison
 * with their source library ("out of date") and copying them back into a library. */
import { validateItemId } from './libraryFolder';
import { findByOrigin } from './libraryRefs';
import type { EmbeddedModel, FootprintDef, LibraryItem, LibraryKind, LibrarySet, ModelSource, Origin, PartDef, Project } from './model';
import { sha256 } from './sha256';

// ------------------------------------------------------------------ model storage

const hashes = new WeakMap<object, string>();

/** Content key of a model text, e.g. `sha256-ab12…`. Equal texts give equal keys, on any platform
 * (the desktop shell hashes library model files the same way). */
export function modelHash(model: EmbeddedModel): string {
  let h = hashes.get(model);
  if (!h) {
    h = `sha256-${sha256(modelHashInput(model.obj, model.mtl))}`;
    hashes.set(model, h);
  }
  return h;
}

/** Text that is hashed for a model: OBJ, a NUL character, MTL (empty when there is none). */
export function modelHashInput(obj: string, mtl: string | null): string {
  return `${obj}\u0000${mtl ?? ''}`;
}

/** Replaces embedded model texts by references into a `models` map (each text stored once). */
export function packModels(library: LibrarySet): { library: LibrarySet; models: Record<string, EmbeddedModel> } {
  const models: Record<string, EmbeddedModel> = {};
  const footprints: LibrarySet['footprints'] = {};
  for (const [key, fp] of Object.entries(library.footprints)) {
    if (fp.model.kind !== 'embedded') {
      footprints[key] = fp;
      continue;
    }
    const ref = modelHash(fp.model);
    models[ref] ??= { obj: fp.model.obj, mtl: fp.model.mtl };
    footprints[key] = { ...fp, model: { kind: 'model', ref } };
  }
  const sorted: Record<string, EmbeddedModel> = {};
  for (const k of Object.keys(models).sort()) sorted[k] = models[k]!;
  return { library: { ...library, footprints }, models: sorted };
}

/** Inverse of packModels. Unknown references become "no model" with a warning. */
export function unpackModels(library: LibrarySet, models: Record<string, EmbeddedModel>): { library: LibrarySet; warnings: string[] } {
  const warnings: string[] = [];
  const footprints: LibrarySet['footprints'] = {};
  // one object per text, so identical models share their parsed geometry and hash
  const shared = new Map<string, ModelSource>();
  for (const [key, fp] of Object.entries(library.footprints)) {
    if (fp.model.kind !== 'model') {
      footprints[key] = fp;
      continue;
    }
    const ref = fp.model.ref;
    let model = shared.get(ref);
    if (!model) {
      const m = models[ref];
      if (!m) warnings.push(`Footprint ${key}: model ${ref} is missing in the file.`);
      model = m ? { kind: 'embedded', obj: m.obj, mtl: m.mtl } : { kind: 'none' };
      if (m) hashes.set(model, ref);
      shared.set(ref, model);
    }
    footprints[key] = { ...fp, model };
  }
  return { library: { ...library, footprints }, warnings };
}

/** Library and path of a footprint's model file, when the model lives in a library folder. */
export function modelFileOf(fp: FootprintDef): { library: string; path: string } | null {
  if (fp.model.kind !== 'file') return null;
  const library = fp.model.library ?? fp.origin?.library;
  return library ? { library, path: fp.model.path } : null;
}

/** Model files the project's footprints refer to (deduplicated). */
export function projectModelFiles(project: Project): { library: string; path: string }[] {
  const seen = new Map<string, { library: string; path: string }>();
  for (const fp of Object.values(project.library.footprints)) {
    const f = modelFileOf(fp);
    if (f) seen.set(`${f.library}/${f.path}`, f);
  }
  return [...seen.values()];
}

/** Embeds the texts of file models (projects are self-contained on disk). Models `lookup` has no
 * text for stay file references. */
export function embedFileModels(project: Project, lookup: (library: string, path: string) => EmbeddedModel | undefined): Project {
  let changed = false;
  const footprints: LibrarySet['footprints'] = {};
  for (const [key, fp] of Object.entries(project.library.footprints)) {
    const f = modelFileOf(fp);
    const text = f && lookup(f.library, f.path);
    if (text) {
      footprints[key] = { ...fp, model: { kind: 'embedded', obj: text.obj, mtl: text.mtl } };
      changed = true;
    } else footprints[key] = fp;
  }
  return changed ? { ...project, library: { ...project.library, footprints } } : project;
}

// ------------------------------------------------------------------ out of date

/** `current`: same as the library; `outdated`: the library has a different version; `missing`:
 * the source library is not loaded or no longer has the item; `local`: no known source. */
export type SourceStatus = 'current' | 'outdated' | 'missing' | 'local';

/** Content hash of a library model file, undefined while unknown. */
export type FileModelHash = (library: string, path: string) => string | undefined;

/** JSON with sorted keys and without undefined values, for comparing data regardless of the
 * order its keys were added in. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Model identity for comparisons; null when it cannot be known yet (hash still loading). */
function modelIdentity(fp: FootprintDef, fileHash: FileModelHash): string | null {
  const m = fp.model;
  if (m.kind === 'none') return 'none';
  if (m.kind === 'embedded') return modelHash(m);
  if (m.kind === 'model') return m.ref;
  if (m.kind === 'asset') return `asset:${m.path}`;
  const f = modelFileOf(fp);
  return (f && fileHash(f.library, f.path)) ?? null;
}

function originKey(o: Origin | undefined, key: string): string {
  return o ? `${o.library}/${o.id}` : `local/${key}`;
}

function sameContent(kind: LibraryKind, a: LibraryItem, b: LibraryItem, refs: { a: LibrarySet; b: LibrarySet }, fileHash: FileModelHash): boolean {
  const strip = (item: LibraryItem, set: LibrarySet): unknown => {
    const { id: _, origin: __, ...rest } = item as LibraryItem & { origin?: Origin };
    if (kind === 'footprints') return { ...rest, model: null };
    if (kind === 'parts') {
      const p = rest as Omit<PartDef, 'id'>;
      return {
        ...p,
        symbolId: originKey(set.symbols[p.symbolId]?.origin, p.symbolId),
        variants: p.variants.map((v) => ({ ...v, footprintId: originKey(set.footprints[v.footprintId]?.origin, v.footprintId) })),
      };
    }
    return rest;
  };
  if (canonicalJson(strip(a, refs.a)) !== canonicalJson(strip(b, refs.b))) return false;
  if (kind === 'footprints') {
    const ma = modelIdentity(a as FootprintDef, fileHash);
    const mb = modelIdentity(b as FootprintDef, fileHash);
    return ma === null || mb === null || ma === mb;
  }
  return true;
}

/** How an embedded item compares to its source in the (combined) library. */
export function itemStatus(project: Project, library: LibrarySet, kind: LibraryKind, key: string, fileHash: FileModelHash = () => undefined): SourceStatus {
  const item = project.library[kind][key] as LibraryItem | undefined;
  if (!item) return 'missing';
  const origin = (item as { origin?: Origin }).origin;
  if (!origin) return 'local';
  const libKey = findByOrigin(library[kind], origin);
  if (libKey === null) return 'missing';
  const source = library[kind][libKey] as LibraryItem;
  return sameContent(kind, item, source, { a: project.library, b: library }, fileHash) ? 'current' : 'outdated';
}

/** Status of a part including its symbol and footprints: outdated when any of them is. */
export function partStatus(project: Project, library: LibrarySet, partKey: string, fileHash: FileModelHash = () => undefined): SourceStatus {
  const part = project.library.parts[partKey];
  if (!part) return 'missing';
  const statuses = [
    itemStatus(project, library, 'parts', partKey, fileHash),
    itemStatus(project, library, 'symbols', part.symbolId, fileHash),
    ...part.variants.map((v) => itemStatus(project, library, 'footprints', v.footprintId, fileHash)),
  ];
  if (statuses[0] === 'local' || statuses[0] === 'missing') return statuses[0];
  return statuses.includes('outdated') ? 'outdated' : 'current';
}

// ------------------------------------------------------------------ copy to library

export interface CopyPlan {
  items: { kind: LibraryKind; id: string; item: LibraryItem }[];
  /** model texts to write into the library, path without extension */
  models: { path: string; model: EmbeddedModel | { library: string; path: string } }[];
  /** embedded key -> ID in the target library */
  ids: Record<LibraryKind, Record<string, string>>;
}

function freeId(base: string, taken: Set<string>): string {
  const clean = base.replace(/^[^:]*:/, '').replace(/[^A-Za-z0-9_.+-]+/g, '_').replace(/^[._]+|[._]+$/g, '') || 'ITEM';
  let id = clean;
  for (let n = 2; validateItemId(id, taken) !== null; n++) id = `${clean}_${n}`;
  taken.add(id);
  return id;
}

/** Plans copying embedded parts (with their symbols and footprints) into a library. Items get
 * their original ID where it is free in the target, otherwise a numbered one; models are written
 * into the library's models/ folder. */
export function planCopyToLibrary(project: Project, partKeys: string[], target: LibrarySet): CopyPlan {
  const plan: CopyPlan = { items: [], models: [], ids: { symbols: {}, footprints: {}, parts: {} } };
  const taken: Record<LibraryKind, Set<string>> = {
    symbols: new Set(Object.keys(target.symbols)),
    footprints: new Set(Object.keys(target.footprints)),
    parts: new Set(Object.keys(target.parts)),
  };
  const modelPaths = new Set<string>();
  const idFor = (kind: LibraryKind, key: string, item: { origin?: Origin | undefined }) => (plan.ids[kind][key] ??= freeId(item.origin?.id ?? key, taken[kind]));

  for (const partKey of partKeys) {
    const part = project.library.parts[partKey];
    if (!part || plan.ids.parts[partKey]) continue;
    const symbol = project.library.symbols[part.symbolId];
    let symbolId = part.symbolId;
    if (symbol) {
      const known = plan.ids.symbols[part.symbolId];
      symbolId = idFor('symbols', part.symbolId, symbol);
      if (!known) plan.items.push({ kind: 'symbols', id: symbolId, item: { ...symbol, id: symbolId, origin: undefined } });
    }
    const variants = part.variants.map((v) => {
      const fp = project.library.footprints[v.footprintId];
      if (!fp) return v;
      const known = plan.ids.footprints[v.footprintId];
      const fpId = idFor('footprints', v.footprintId, fp);
      if (!known) {
        let model: FootprintDef['model'] = fp.model;
        const file = modelFileOf(fp);
        if (fp.model.kind === 'embedded' || file) {
          let path = `models/${fpId}`;
          for (let n = 2; modelPaths.has(path.toLowerCase()); n++) path = `models/${fpId}_${n}`;
          modelPaths.add(path.toLowerCase());
          plan.models.push({ path, model: fp.model.kind === 'embedded' ? { obj: fp.model.obj, mtl: fp.model.mtl } : file! });
          model = { kind: 'file', path };
        } else if (fp.model.kind !== 'none') model = { kind: 'none' };
        plan.items.push({ kind: 'footprints', id: fpId, item: { ...fp, id: fpId, model, origin: undefined } });
      }
      return { ...v, footprintId: fpId };
    });
    const id = idFor('parts', partKey, part);
    plan.items.push({ kind: 'parts', id, item: { ...part, id, symbolId, variants, origin: undefined } });
  }
  return plan;
}
