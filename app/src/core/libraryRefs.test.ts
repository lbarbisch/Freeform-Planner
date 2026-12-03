import { describe, expect, it } from 'vitest';
import { embedPartKeyed, placePart, setWireFootprint, insertLayoutWire, updateFromLibrary, wireFootprints } from './commands';
import { validatePart } from './libraryCommands';
import { combineLibraries, duplicateNames, findByOrigin, renameLibraryRefs, resolveRef, retargetPart, scopeFor, splitRef, type NamedLibrary } from './libraryRefs';
import { emptyLibrarySet, emptyProject, type LibrarySet } from './model';
import { testLibrary } from './testing';

const builtin: NamedLibrary = { uuid: 'u-builtin', name: 'builtin', items: testLibrary() };
const t = testLibrary();
// a user library: its own RES (same ID as built-in), and a part that uses the built-in symbol
const mineItems: LibrarySet = {
  symbols: {},
  footprints: { F: { ...t.footprints.R_SHORT!, id: 'F', model: { kind: 'file', path: 'models/F' } } },
  parts: {
    RES: { ...t.parts.RES!, description: 'mine', symbolId: 'builtin:R', variants: [{ footprintId: 'F', pinMap: { '1': '1', '2': '2' } }] },
    LED: { ...t.parts.DIODE!, id: 'LED', symbolId: 'builtin:D', variants: [{ footprintId: 'builtin:R_LONG', pinMap: { '1': '1', '2': '2' } }] },
  },
};
const mine: NamedLibrary = { uuid: 'u-mine', name: 'mine', items: mineItems };
const libs = [builtin, mine];

describe('library references', () => {
  it('splits and resolves references', () => {
    expect(splitRef('RES')).toEqual({ library: null, id: 'RES' });
    expect(splitRef('builtin:RES')).toEqual({ library: 'builtin', id: 'RES' });
    expect(resolveRef(libs, mine, 'symbols', 'builtin:R')).toEqual({ library: builtin, id: 'R' });
    expect(resolveRef(libs, mine, 'footprints', 'F')).toEqual({ library: mine, id: 'F' });
    expect(resolveRef(libs, mine, 'symbols', 'R')).toBeNull();
    expect(resolveRef(libs, mine, 'symbols', 'nope:R')).toBeNull();
  });

  it('validates parts against their scope', () => {
    const scope = scopeFor(libs, mine);
    expect(validatePart(scope, mine.items.parts.LED!)).toEqual([]);
    expect(Object.keys(scope.footprints)).toEqual(expect.arrayContaining(['F', 'mine:F', 'builtin:R_LONG']));
  });

  it('combines libraries: plain IDs where unique, name:ID where not', () => {
    const c = combineLibraries(libs);
    expect(Object.keys(c.parts).sort()).toEqual(['DIODE', 'GND', 'LED', 'builtin:RES', 'mine:RES']);
    expect(c.parts['mine:RES']).toMatchObject({ id: 'mine:RES', symbolId: 'R', description: 'mine', origin: { library: 'u-mine', libraryName: 'mine', id: 'RES' } });
    expect(c.parts.LED!.variants[0]!.footprintId).toBe('R_LONG');
    expect(c.footprints.F!.model).toEqual({ kind: 'file', path: 'models/F', library: 'u-mine' });
    expect(validatePart(c, c.parts['mine:RES']!)).toEqual([]);
    expect(findByOrigin(c.parts, { library: 'u-mine', libraryName: 'x', id: 'RES' })).toBe('mine:RES');
    expect(findByOrigin(c.parts, undefined)).toBeNull();
  });

  it('retargets references of copied parts', () => {
    const empty: NamedLibrary = { uuid: 'u-new', name: 'new', items: emptyLibrarySet() };
    expect(retargetPart(builtin.items.parts.RES!, [...libs, empty], builtin, empty)).toMatchObject({ symbolId: 'builtin:R', variants: [{ footprintId: 'builtin:R_LONG' }, { footprintId: 'builtin:R_SHORT' }] });
    expect(retargetPart(mine.items.parts.LED!, libs, mine, builtin)).toMatchObject({ symbolId: 'D', variants: [{ footprintId: 'R_LONG' }] });
  });

  it('rewrites references when a library is renamed', () => {
    const renamed = renameLibraryRefs(mine.items, 'builtin', 'base');
    expect(renamed.parts.LED).toMatchObject({ symbolId: 'base:D', variants: [{ footprintId: 'base:R_LONG' }] });
    expect(renameLibraryRefs(builtin.items, 'x', 'y')).toBe(builtin.items);
  });

  it('finds duplicate names', () => {
    expect([...duplicateNames([{ name: 'a' }, { name: 'b' }, { name: 'a' }])]).toEqual([2]);
  });
});

describe('embedding parts from several libraries', () => {
  const c = combineLibraries(libs);

  it('keeps plain keys where they are free and uses name:ID otherwise', () => {
    let p = placePart(emptyProject(), c, 'builtin:RES', [0, 0]).project;
    const r = placePart(p, c, 'mine:RES', [10, 0]);
    p = r.project;
    expect(Object.keys(p.library.parts).sort()).toEqual(['RES', 'mine:RES']);
    expect(p.library.parts.RES!.origin!.library).toBe('u-builtin');
    expect(p.library.parts['mine:RES']).toMatchObject({ id: 'mine:RES', symbolId: 'R', variants: [{ footprintId: 'F' }] });
    expect(p.schematic.instances[r.id]!.partId).toBe('mine:RES');
    // placing again reuses the embedded copy of the same origin
    expect(embedPartKeyed(p, c, 'mine:RES').key).toBe('mine:RES');
    expect(embedPartKeyed(p, c, 'builtin:RES').key).toBe('RES');
  });

  it('numbers keys when name:ID is taken too', () => {
    let p = placePart(emptyProject(), c, 'mine:RES', [0, 0]).project;
    p = { ...p, library: { ...p.library, parts: { ...p.library.parts, 'builtin:RES': { ...p.library.parts.RES!, origin: undefined } } } };
    expect(embedPartKeyed(p, c, 'builtin:RES').key).toBe('builtin:RES_2');
  });

  it('updates selected parts from their origin', () => {
    const p = placePart(emptyProject(), c, 'mine:RES', [0, 0]).project;
    const newer = combineLibraries([builtin, { ...mine, items: { ...mineItems, parts: { ...mineItems.parts, RES: { ...mineItems.parts.RES!, description: 'v2' } } } }]);
    expect(updateFromLibrary(p, newer, ['RES']).library.parts.RES!.description).toBe('v2');
    expect(updateFromLibrary(p, newer, []).library.parts.RES!.description).toBe('mine');
    expect(updateFromLibrary(p, newer).library.parts.RES!.description).toBe('v2');
  });

  it('keeps the key of origin-less parts updated by key', () => {
    const p = placePart(emptyProject(), t, 'RES', [0, 0]).project;
    const newer = { ...t, parts: { ...t.parts, RES: { ...t.parts.RES!, description: 'v2' } } };
    expect(updateFromLibrary(p, newer, ['RES']).library.parts.RES).toMatchObject({ id: 'RES', description: 'v2' });
  });

  it('embeds wire footprints by origin', () => {
    const r = placePart(emptyProject(), c, 'builtin:RES', [0, 0]);
    const w = insertLayoutWire(r.project, c, { instanceId: r.id, pin: '1' }, [0, 0, 0]);
    expect(w.project.layout.wires[w.id!]!.footprintId).toBe('WIRE_A');
    expect(wireFootprints(w.project, c).map((f) => f.id)).toEqual(['WIRE_A', 'WIRE_B']);
    const p2 = setWireFootprint(w.project, c, w.id!, 'WIRE_B');
    expect(p2.layout.wires[w.id!]!.footprintId).toBe('WIRE_B');
    expect(setWireFootprint(p2, c, w.id!, 'R_LONG')).toBe(p2);
    expect(setWireFootprint(p2, c, w.id!, 'WIRE_A').layout.wires[w.id!]!.footprintId).toBe('WIRE_A');
  });
});
