import { describe, expect, it } from 'vitest';
import { addWire, placePart } from './commands';
import { FileFormatError, loadProject, loadProjectText, saveProjectText } from './fileFormat';
import { combineLibraries, type NamedLibrary } from './libraryRefs';
import { emptyProject, type Project } from './model';
import { modelHash } from './projectLibrary';
import { testLibrary } from './testing';

const lib = testLibrary();

describe('project files', () => {
  it('round-trips through JSON', () => {
    let p = placePart(emptyProject('demo'), lib, 'RES', [0, 0]).project;
    p = placePart(p, lib, 'RES', [10, 0]).project;
    p = addWire(p, [3, 0], [7, 0]).project;
    const loaded = loadProjectText(saveProjectText(p), lib);
    expect(loaded.project).toEqual(p);
    expect(loaded.warnings).toEqual([]);
  });

  it('prunes unused library items on save', () => {
    const p = placePart(emptyProject(), lib, 'RES', [0, 0]).project;
    const withExtra = { ...p, library: { ...p.library, parts: { ...p.library.parts, DIODE: lib.parts.DIODE! } } };
    expect(JSON.parse(saveProjectText(withExtra)).library.parts).not.toHaveProperty('DIODE');
  });

  it('rejects garbage with a readable error', () => {
    expect(() => loadProjectText('not json', lib)).toThrow(FileFormatError);
    expect(() => loadProject(null, lib)).toThrow(/Not a project/);
    expect(() => loadProject({ formatVersion: 2, kind: 'freeform-planner-project' }, lib)).toThrow(/Invalid project file/);
    expect(() => loadProject({ formatVersion: 0 }, lib)).toThrow(/Invalid legacy project/);
  });

  it('refuses files from newer versions', () => {
    expect(() => loadProject({ ...emptyProject(), formatVersion: 99 }, lib)).toThrow(/newer version/);
  });
});

describe('format 2', () => {
  const builtin: NamedLibrary = { uuid: 'uuid-builtin', name: 'builtin', items: testLibrary() };
  const combined = combineLibraries([builtin]);

  it('stores each model text once and expands it again on load', () => {
    const model = { kind: 'embedded' as const, obj: 'v 0 0 0', mtl: null };
    let p = placePart(emptyProject(), lib, 'RES', [0, 0]).project;
    p = { ...p, library: { ...p.library, footprints: { R_LONG: { ...p.library.footprints.R_LONG!, model }, R_SHORT: { ...p.library.footprints.R_SHORT!, model: { ...model } } } } };
    const data = JSON.parse(saveProjectText(p));
    expect(data.formatVersion).toBe(2);
    expect(Object.keys(data.models)).toEqual([modelHash(model)]);
    expect(data.library.footprints.R_LONG.model).toEqual({ kind: 'model', ref: modelHash(model) });
    const loaded = loadProject(data, lib);
    expect(loaded.warnings).toEqual([]);
    expect(loaded.project.library.footprints.R_SHORT!.model).toEqual(model);
    expect(loaded.project).toEqual(p);
  });

  it('warns about missing model texts', () => {
    const p = placePart(emptyProject(), lib, 'RES', [0, 0]).project;
    const data = JSON.parse(saveProjectText(p));
    data.library.footprints.R_LONG.model = { kind: 'model', ref: 'sha256-nope' };
    const r = loadProject(data, lib);
    expect(r.warnings[0]).toMatch(/sha256-nope is missing/);
    expect(r.project.library.footprints.R_LONG!.model).toEqual({ kind: 'none' });
  });

  it('migrates format 1: origins of built-in items, asset models become built-in model files', () => {
    const v2 = placePart(emptyProject('old'), lib, 'RES', [0, 0]).project;
    const custom = { ...lib.parts.DIODE!, id: 'MYPART' };
    const fps = { ...v2.library.footprints, R_LONG: { ...v2.library.footprints.R_LONG!, model: { kind: 'asset' as const, path: 'models/R' } } };
    const v1 = { ...v2, formatVersion: 1, libraries: undefined, library: { ...v2.library, footprints: fps, parts: { ...v2.library.parts, MYPART: custom } } };
    const { project, warnings } = loadProject(JSON.parse(JSON.stringify(v1)), combined, { builtin });
    expect(warnings).toEqual([]);
    expect(project.formatVersion).toBe(2);
    expect(project.libraries).toEqual([]);
    expect(project.library.parts.RES!.origin).toEqual({ library: 'uuid-builtin', libraryName: 'builtin', id: 'RES' });
    expect(project.library.parts.MYPART!.origin).toBeUndefined();
    expect(project.library.footprints.R_LONG!.model).toEqual({ kind: 'file', path: 'models/R', library: 'uuid-builtin' });
    // without the built-in library nothing is guessed
    const plain = loadProject(JSON.parse(JSON.stringify(v1)), lib).project;
    expect(plain.library.parts.RES!.origin).toBeUndefined();
    expect(plain.library.footprints.R_LONG!.model.kind).toBe('asset');
  });

  it('rejects invalid format 1 files', () => {
    expect(() => loadProject({ formatVersion: 1, kind: 'freeform-planner-project' }, lib)).toThrow(/Invalid project file/);
  });

  it('keeps project library paths', () => {
    const p: Project = { ...emptyProject(), libraries: ['./lib', '../shared'] };
    expect(loadProjectText(saveProjectText(p), lib).project.libraries).toEqual(['./lib', '../shared']);
  });
});

describe('legacy projects', () => {
  const legacy = {
    formatVersion: 0,
    kind: 'freeform-planner-legacy',
    components: {
      R1: { value: 'RES', footprint: 1, position: [1, 2, 3], rotation: [0, 0, 0, 1] },
      R2: { value: 'RES', footprint: 7, position: [4, 5, 6], rotation: [0, 0, 0, 1] },
      X1: { value: 'UNKNOWN', footprint: 0, position: [0, 0, 0], rotation: [0, 0, 0, 1] },
      WIRE0: { value: 'WIRE', footprint: 0, footprintId: 'WIRE_B', position: [7, 7, 7], rotation: [0, 0, 0, 1] },
    },
    nets: {
      N1: { R1: '2', R2: '1', WIRE0_1: 1, WIRE0_2: 2 },
      'unconnected-(R1-Pad1)': { R1: '1' },
      N2: { R2: '5' },
    },
  };

  it('generates a schematic with labels that reproduces the nets', () => {
    const { project, warnings } = loadProject(legacy, lib);
    const refs = Object.values(project.schematic.instances).map((i) => i.ref);
    expect(refs).toEqual(['R1', 'R2']);
    expect(Object.values(project.schematic.labels).map((l) => l.name)).toEqual(['N1', 'N1']);
    expect(warnings.join()).toMatch(/UNKNOWN/);
    expect(warnings.join()).toMatch(/R2 has no pin 5/);

    const [i1, i2] = Object.keys(project.schematic.instances);
    expect(project.layout.placements[i1!]).toEqual({ position: [1, 2, 3], rotation: [0, 0, 0, 1], variant: 1 });
    // out of range footprint index is clamped
    expect(project.layout.placements[i2!]!.variant).toBe(1);
    const wire = Object.values(project.layout.wires)[0]!;
    expect(wire).toMatchObject({ footprintId: 'WIRE_B', position: [7, 7, 7], netAnchor: { instanceId: i1, pin: '2' } });
  });
});
