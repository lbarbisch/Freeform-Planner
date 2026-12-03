/** Loading and saving of project and library files, including migration of older formats.
 *
 * Every format version ever released must keep loading: the golden corpus in fixtures/ is
 * loaded by the test suite on every build.
 */
import { z } from 'zod';
import { round, round3, type Quat, type Vec2 } from './geometry';
import { syncLayout } from './layout';
import { CURRENT_FORMAT_VERSION, emptyProject, LIBRARY_KINDS, projectFileSchema, projectV1Schema, type LibraryItem, type LibrarySet, type Project, type ProjectV1, type SymbolInstance } from './model';
import { embedPartKeyed, nextId, pruneLibrary } from './commands';
import type { NamedLibrary } from './libraryRefs';
import { packModels, unpackModels } from './projectLibrary';
import { instancePinPoints, naturalCompare } from './netlist';

export class FileFormatError extends Error {}

// ------------------------------------------------------------------ legacy (v0.1.x .ffps)

/** Format written by tools/convert_legacy.py from a v0.1.x .ffps pickle. Coordinates are
 * already converted into the right-handed Y-up frame. */
export const legacyProjectSchema = z.object({
  formatVersion: z.literal(0),
  kind: z.literal('freeform-planner-legacy'),
  components: z.record(
    z.string(),
    z.object({
      value: z.string(),
      footprint: z.number().int().nonnegative(),
      /** footprint class name; v0.1.x footprint indices are per part, so wires need the name */
      footprintId: z.string().nullable().optional(),
      position: z.tuple([z.number(), z.number(), z.number()]),
      rotation: z.tuple([z.number(), z.number(), z.number(), z.number()]),
    }),
  ),
  /** net name -> { designator or WIREn_k : pin } */
  nets: z.record(z.string(), z.record(z.string(), z.union([z.string(), z.number()]))),
});
export type LegacyProject = z.infer<typeof legacyProjectSchema>;

const LEGACY_COLUMNS = 6;
const LEGACY_SPACING: Vec2 = [24, 20];

/** Old projects have no schematic. One is generated: every part is placed on a grid and each
 * connected pin gets a net label carrying the old net name, which reproduces the exact nets. */
export function migrateLegacy(legacy: LegacyProject, library: LibrarySet, name = 'Imported project'): LoadResult {
  // the library is the combined view: parts are found by the ID they had in v0.1.x
  const byId = (kind: 'parts' | 'footprints', id: string) => library[kind][id] ?? Object.values(library[kind]).find((i) => i.origin?.id === id);
  let project = emptyProject(name);
  const designators = Object.keys(legacy.components)
    .filter((d) => legacy.components[d]!.value !== 'WIRE')
    .sort(naturalCompare);
  const idOf = new Map<string, string>();
  const warnings: string[] = [];

  designators.forEach((designator, n) => {
    const c = legacy.components[designator]!;
    const part = byId('parts', c.value);
    if (!part) {
      warnings.push(`no library part "${c.value}" for ${designator}, skipped`);
      return;
    }
    const embedded = embedPartKeyed(project, library, part.id);
    project = embedded.project;
    const id = nextId('i', project.schematic.instances);
    const at: Vec2 = [(n % LEGACY_COLUMNS) * LEGACY_SPACING[0], Math.floor(n / LEGACY_COLUMNS) * LEGACY_SPACING[1]];
    const instance: SymbolInstance = { id, partId: embedded.key, ref: designator, value: part.defaultValue, at, rotation: 0, mirror: false };
    project.schematic.instances[id] = instance;
    project.layout.placements[id] = {
      position: round3(c.position),
      rotation: c.rotation.map((v) => round(v)) as Quat,
      variant: Math.min(c.footprint, part.variants.length - 1),
    };
    idOf.set(designator, id);
  });

  const netNames = Object.keys(legacy.nets).sort(naturalCompare);
  for (const net of netNames) {
    if (net.includes('unconnected')) continue;
    const members = legacy.nets[net]!;
    let anchor: { instanceId: string; pin: string } | undefined;
    for (const designator of Object.keys(members).sort(naturalCompare)) {
      const id = idOf.get(designator);
      if (!id) continue;
      const instance = project.schematic.instances[id]!;
      const symbol = project.library.symbols[project.library.parts[instance.partId]!.symbolId]!;
      const pin = String(members[designator]);
      const point = instancePinPoints(instance, symbol).find((p) => p.pin === pin)?.point;
      if (!point) {
        warnings.push(`${designator} has no pin ${pin}`);
        continue;
      }
      const labelId = nextId('l', project.schematic.labels);
      project.schematic.labels[labelId] = { id: labelId, at: point, name: net };
      anchor ??= { instanceId: id, pin };
    }
    // wires are stored as WIREn_1 / WIREn_2 members of the net
    const wireNames = new Set(
      Object.keys(members)
        .filter((k) => /^WIRE\d+_\d+$/.test(k))
        .map((k) => k.slice(0, k.lastIndexOf('_'))),
    );
    for (const wireName of [...wireNames].sort(naturalCompare)) {
      const c = legacy.components[wireName];
      if (!c || !anchor) continue;
      const shapes = Object.values(library.footprints)
        .filter((f) => f.isWire)
        .sort((a, b) => naturalCompare(a.id, b.id));
      const footprint = (c.footprintId ? byId('footprints', c.footprintId) : undefined) ?? shapes[c.footprint] ?? shapes[0];
      if (!footprint) continue;
      for (const f of shapes) project.library.footprints[f.id] = f;
      const id = nextId('lw', project.layout.wires);
      project.layout.wires[id] = {
        id,
        footprintId: footprint.id,
        position: round3(c.position),
        rotation: c.rotation.map((v) => round(v)) as Quat,
        netAnchor: anchor,
      };
    }
  }
  return { project: syncLayout(project), warnings };
}

// ------------------------------------------------------------------ format 1

/** Format 1 had no origins and referenced built-in models as app assets. Items whose ID exists
 * in the built-in library are taken to come from it; asset models become model files of the
 * built-in library (embedded on the next save). */
export function migrateV1(p: ProjectV1, builtin: NamedLibrary | undefined): Project {
  const library: LibrarySet = { symbols: {}, footprints: {}, parts: {} };
  for (const kind of LIBRARY_KINDS) {
    const target = library[kind] as Record<string, LibraryItem>;
    for (const [key, item] of Object.entries(p.library[kind] as Record<string, LibraryItem>)) {
      let next: LibraryItem = item;
      if (builtin && key in builtin.items[kind]) next = { ...next, origin: { library: builtin.uuid, libraryName: builtin.name, id: key } };
      if (kind === 'footprints' && builtin) {
        const fp = next as LibrarySet['footprints'][string];
        if (fp.model.kind === 'asset') next = { ...fp, model: { kind: 'file', path: fp.model.path, library: builtin.uuid } };
      }
      target[key] = next;
    }
  }
  return { formatVersion: CURRENT_FORMAT_VERSION, kind: p.kind, name: p.name, libraries: [], library, schematic: p.schematic, layout: p.layout };
}

// ------------------------------------------------------------------ public API

function formatIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
    .join('\n');
}

export interface LoadResult {
  project: Project;
  /** non fatal problems, e.g. parts that could not be resolved during migration */
  warnings: string[];
}

export interface LoadOptions {
  /** the built-in library, for guessing the origin of items in format 1 files */
  builtin?: NamedLibrary;
}

/** Parses any supported project file version and returns a current-version project. `library`
 * is the combined library, used for v0.1.x projects (they only name their parts). */
export function loadProject(data: unknown, library: LibrarySet, opts: LoadOptions = {}): LoadResult {
  if (typeof data !== 'object' || data === null) throw new FileFormatError('Not a project file.');
  const version = (data as { formatVersion?: unknown }).formatVersion;
  if (version === 0) {
    const legacy = legacyProjectSchema.safeParse(data);
    if (!legacy.success) throw new FileFormatError(`Invalid legacy project:\n${formatIssues(legacy.error)}`);
    return migrateLegacy(legacy.data, library);
  }
  if (typeof version === 'number' && version > CURRENT_FORMAT_VERSION) {
    throw new FileFormatError(`This project was saved by a newer version (format ${version}). Please update Freeform-Planner.`);
  }
  if (version === 1) {
    const v1 = projectV1Schema.safeParse(data);
    if (!v1.success) throw new FileFormatError(`Invalid project file:\n${formatIssues(v1.error)}`);
    return { project: syncLayout(migrateV1(v1.data, opts.builtin)), warnings: [] };
  }
  const parsed = projectFileSchema.safeParse(data);
  if (!parsed.success) throw new FileFormatError(`Invalid project file:\n${formatIssues(parsed.error)}`);
  const { models, ...stored } = parsed.data;
  const unpacked = unpackModels(stored.library, models);
  return { project: syncLayout({ ...stored, library: unpacked.library }), warnings: unpacked.warnings };
}

export function loadProjectText(text: string, library: LibrarySet, opts: LoadOptions = {}): LoadResult {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new FileFormatError('The file is not valid JSON.');
  }
  return loadProject(data, library, opts);
}

/** Project file text. Model texts are stored once in `models`; embed model files first (see
 * embedFileModels) to make the file self-contained. */
export function saveProjectText(project: Project): string {
  const pruned = pruneLibrary(project);
  const { library, models } = packModels(pruned.library);
  const { schematic, layout, ...head } = pruned;
  return JSON.stringify({ ...head, library, models, schematic, layout }, null, 1) + '\n';
}
