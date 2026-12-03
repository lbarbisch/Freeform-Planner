import { describe, expect, it } from 'vitest';
import {
  diffLibrary,
  itemPath,
  libraryToFiles,
  modelPathOf,
  newLibraryMeta,
  parseItem,
  parseItemPath,
  parseLibraryFolder,
  parseLibraryMeta,
  serializeItem,
  validateItemId,
} from './libraryFolder';
import { upsert } from './libraryCommands';
import { emptyLibrarySet } from './model';
import { testLibrary } from './testing';

const meta = newLibraryMeta('uuid-1', 'mine');

describe('library folders', () => {
  it('round-trips a library through its files', () => {
    const items = testLibrary();
    const files = libraryToFiles(meta, items);
    expect(Object.keys(files).sort()).toContain('symbols/R.json');
    expect(files['parts/RES.json']).toMatch(/^\{\n "id": "RES",\n "name": "RES",/);
    const parsed = parseLibraryFolder(files, ['models/R.obj', 'models/R.mtl', 'models\\sub\\X.OBJ', 'readme.txt']);
    expect(parsed.meta).toEqual(meta);
    expect(parsed.items).toEqual(items);
    expect(parsed.errors).toEqual([]);
    expect(parsed.models).toEqual(['models/R', 'models/sub/X']);
  });

  it('lists broken files as errors and keeps loading the rest', () => {
    const files = {
      ...libraryToFiles(meta, testLibrary()),
      'symbols/BROKEN.json': '{',
      'symbols/BAD.json': '{"name": 3}',
      'symbols/r.json': libraryToFiles(meta, testLibrary())['symbols/R.json']!,
      'parts/CON.json': '{}',
      'notes/x.json': 'ignored',
    };
    const parsed = parseLibraryFolder(files);
    expect(Object.keys(parsed.items.symbols).sort()).toEqual(['D', 'GND', 'R']);
    const byFile = Object.fromEntries(parsed.errors.map((e) => [e.file, e.message]));
    expect(byFile['symbols/BROKEN.json']).toBe('not valid JSON');
    expect(byFile['symbols/BAD.json']).toMatch(/name/);
    expect(byFile['symbols/r.json']).toMatch(/same ID as symbols\/R.json/);
    expect(byFile['parts/CON.json']).toMatch(/reserved/);
  });

  it('uses the file name as ID and warns when the id field differs', () => {
    const text = serializeItem('symbols', { ...testLibrary().symbols.R!, id: 'OTHER' });
    const r = parseItem('symbols', 'R', text);
    expect(r.item.id).toBe('R');
    expect(r.warnings[0]).toMatch(/differs from the file name/);
  });

  it('only allows model files in library folders', () => {
    const fp = { ...testLibrary().footprints.R_LONG!, model: { kind: 'embedded', obj: '', mtl: null } };
    expect(() => parseItem('footprints', 'R_LONG', JSON.stringify(fp))).toThrow(/not allowed in library folders/);
  });

  it('strips in-memory data when writing items', () => {
    const fp = { ...testLibrary().footprints.R_LONG!, model: { kind: 'file' as const, path: 'models/R', library: 'uuid-1' }, origin: { library: 'u', libraryName: 'n', id: 'R_LONG' } };
    const data = JSON.parse(serializeItem('footprints', fp));
    expect(data.model).toEqual({ kind: 'file', path: 'models/R' });
    expect(data.origin).toBeUndefined();
  });

  it('validates library.json', () => {
    expect(() => parseLibraryFolder({})).toThrow(/library.json is missing/);
    expect(() => parseLibraryMeta('{')).toThrow(/not valid JSON/);
    expect(() => parseLibraryMeta('{"kind": "x"}')).toThrow(/library.json/);
    expect(() => parseLibraryMeta(JSON.stringify({ ...meta, formatVersion: 7 }))).toThrow(/newer version/);
  });

  it('checks item IDs', () => {
    expect(validateItemId('RES_0603.v2+x-1')).toBeNull();
    expect(validateItemId('')).toMatch(/empty/);
    expect(validateItemId('a b')).toMatch(/may only contain/);
    expect(validateItemId('builtin:RES')).toMatch(/may only contain/);
    expect(validateItemId('aux')).toMatch(/reserved/);
    expect(validateItemId('NUL.json')).toMatch(/reserved/);
    expect(validateItemId('.x')).toMatch(/dot/);
    expect(validateItemId('Res', ['RES'])).toMatch(/only in case/);
    expect(validateItemId('RES', ['RES'])).toMatch(/already exists/);
    expect(validateItemId('RES', ['RES'], 'RES')).toBeNull();
  });

  it('maps paths', () => {
    expect(itemPath('parts', 'RES')).toBe('parts/RES.json');
    expect(parseItemPath('parts/RES.json')).toEqual({ kind: 'parts', id: 'RES' });
    expect(parseItemPath('parts\\RES.json')).toEqual({ kind: 'parts', id: 'RES' });
    expect(parseItemPath('parts/sub/RES.json')).toBeNull();
    expect(parseItemPath('library.json')).toBeNull();
    expect(modelPathOf('models/a/b.obj')).toBe('models/a/b');
    expect(modelPathOf('models/a/b.mtl')).toBeNull();
  });

  it('diffs two versions of a library by item', () => {
    const a = testLibrary();
    expect(diffLibrary(a, a)).toEqual([]);
    const sym = { ...a.symbols.R!, name: 'changed' };
    let b = upsert(a, 'symbols', sym);
    const parts = { ...b.parts };
    delete parts.GND;
    b = { ...b, parts };
    expect(diffLibrary(a, b)).toEqual([
      { kind: 'symbols', id: 'R', item: sym },
      { kind: 'parts', id: 'GND', item: null },
    ]);
    expect(diffLibrary(emptyLibrarySet(), { ...emptyLibrarySet(), footprints: { X: a.footprints.R_LONG! } })).toEqual([{ kind: 'footprints', id: 'X', item: a.footprints.R_LONG }]);
  });
});
