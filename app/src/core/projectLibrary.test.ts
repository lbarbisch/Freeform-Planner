import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { placePart } from './commands';
import { combineLibraries, type NamedLibrary } from './libraryRefs';
import { emptyProject, type LibrarySet } from './model';
import { canonicalJson, embedFileModels, itemStatus, modelHash, modelHashInput, packModels, partStatus, planCopyToLibrary, projectModelFiles, unpackModels } from './projectLibrary';
import { sha256 } from './sha256';
import { testLibrary } from './testing';

const t = testLibrary();
const withModel: LibrarySet = { ...t, footprints: { ...t.footprints, R_LONG: { ...t.footprints.R_LONG!, model: { kind: 'file', path: 'models/R_LONG' } } } };
const builtin: NamedLibrary = { uuid: 'u-b', name: 'builtin', items: withModel };
const lib = combineLibraries([builtin]);

describe('sha256', () => {
  it.each(['', 'abc', 'x'.repeat(1000), 'Grüße ✓ 𝄞', 'lone \ud800 surrogate'])('matches node:crypto for %j', (text) => {
    expect(sha256(text)).toBe(createHash('sha256').update(text, 'utf8').digest('hex'));
  });

  it('hashes models like the desktop shell does', () => {
    const m = { obj: 'v 1 2 3', mtl: 'newmtl a' };
    expect(modelHash(m)).toBe(`sha256-${createHash('sha256').update(modelHashInput(m.obj, m.mtl), 'utf8').digest('hex')}`);
    expect(modelHash(m)).toBe(modelHash(m));
  });
});

describe('model storage', () => {
  it('packs and unpacks models', () => {
    const a = { kind: 'embedded' as const, obj: 'o', mtl: null };
    const set: LibrarySet = { ...t, footprints: { A: { ...t.footprints.R_LONG!, model: a }, B: { ...t.footprints.R_SHORT!, model: { ...a } } } };
    const packed = packModels(set);
    expect(Object.keys(packed.models)).toHaveLength(1);
    const unpacked = unpackModels(packed.library, packed.models);
    expect(unpacked.library).toEqual(set);
    // identical texts share one model object
    expect(unpacked.library.footprints.A!.model).toBe(unpacked.library.footprints.B!.model);
  });

  it('embeds library model files', () => {
    const p = placePart(emptyProject(), lib, 'RES', [0, 0]).project;
    expect(projectModelFiles(p)).toEqual([{ library: 'u-b', path: 'models/R_LONG' }]);
    const embedded = embedFileModels(p, (l, path) => (l === 'u-b' && path === 'models/R_LONG' ? { obj: 'o', mtl: 'm' } : undefined));
    expect(embedded.library.footprints.R_LONG!.model).toEqual({ kind: 'embedded', obj: 'o', mtl: 'm' });
    expect(embedFileModels(p, () => undefined)).toBe(p);
  });
});

describe('out of date', () => {
  const placed = placePart(emptyProject(), lib, 'RES', [0, 0]).project;

  it('is current right after placing', () => {
    expect(partStatus(placed, lib, 'RES')).toBe('current');
  });

  it('notices changes of the part, its symbol and its footprints', () => {
    const changed = (items: LibrarySet) => combineLibraries([{ ...builtin, items }]);
    expect(partStatus(placed, changed({ ...withModel, parts: { ...withModel.parts, RES: { ...withModel.parts.RES!, defaultValue: '1k' } } }), 'RES')).toBe('outdated');
    expect(partStatus(placed, changed({ ...withModel, symbols: { ...withModel.symbols, R: { ...withModel.symbols.R!, refPrefix: 'X' } } }), 'RES')).toBe('outdated');
    expect(itemStatus(placed, changed({ ...withModel, footprints: { ...withModel.footprints, R_SHORT: { ...withModel.footprints.R_SHORT!, modelScale: 2 } } }), 'footprints', 'R_SHORT')).toBe('outdated');
  });

  it('ignores key order and compares models by content', () => {
    const reordered = { ...placed, library: { ...placed.library, parts: { RES: JSON.parse(canonicalJson(placed.library.parts.RES)) } } };
    expect(partStatus(reordered, lib, 'RES')).toBe('current');
    const embedded = embedFileModels(placed, () => ({ obj: 'o', mtl: null }));
    const hash = modelHash({ obj: 'o', mtl: null });
    expect(partStatus(embedded, lib, 'RES', () => hash)).toBe('current');
    expect(partStatus(embedded, lib, 'RES', () => 'sha256-other')).toBe('outdated');
    // unknown hash (still loading): not reported
    expect(partStatus(embedded, lib, 'RES')).toBe('current');
  });

  it('reports missing sources and local items', () => {
    expect(partStatus(placed, combineLibraries([]), 'RES')).toBe('missing');
    expect(partStatus(placed, lib, 'NOPE')).toBe('missing');
    const local = placePart(emptyProject(), t, 'RES', [0, 0]).project;
    expect(partStatus(local, lib, 'RES')).toBe('local');
    expect(itemStatus(local, lib, 'symbols', 'NOPE')).toBe('missing');
  });
});

describe('copy parts to a library', () => {
  it('copies parts with symbols, footprints and models, renaming taken IDs', () => {
    let p = placePart(emptyProject(), lib, 'RES', [0, 0]).project;
    p = placePart(p, lib, 'DIODE', [10, 0]).project;
    p = embedFileModels(p, () => ({ obj: 'o', mtl: null }));
    const target: LibrarySet = { symbols: { R: t.symbols.R! }, footprints: {}, parts: {} };
    const plan = planCopyToLibrary(p, ['RES', 'DIODE', 'RES', 'NOPE'], target);
    expect(plan.items.map((i) => `${i.kind}/${i.id}`)).toEqual(['symbols/R_2', 'footprints/R_LONG', 'footprints/R_SHORT', 'parts/RES', 'symbols/D', 'parts/DIODE']);
    const res = plan.items.find((i) => i.id === 'RES')!.item;
    expect(res).toMatchObject({ symbolId: 'R_2', variants: [{ footprintId: 'R_LONG' }, { footprintId: 'R_SHORT' }] });
    expect((res as { origin?: unknown }).origin).toBeUndefined();
    expect(plan.models).toEqual([{ path: 'models/R_LONG', model: { obj: 'o', mtl: null } }]);
    expect(plan.items.find((i) => i.id === 'R_LONG')!.item).toMatchObject({ model: { kind: 'file', path: 'models/R_LONG' } });
  });

  it('copies library model files by reference', () => {
    const p = placePart(emptyProject(), lib, 'RES', [0, 0]).project;
    const plan = planCopyToLibrary(p, ['RES'], { symbols: {}, footprints: {}, parts: {} });
    expect(plan.models).toEqual([{ path: 'models/R_LONG', model: { library: 'u-b', path: 'models/R_LONG' } }]);
  });
});
