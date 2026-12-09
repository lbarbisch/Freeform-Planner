/** Main-process services against temporary directories (no Electron needed). */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { libraryToFiles, newLibraryMeta, serializeItem } from '../../src/core/libraryFolder';
import { modelHash } from '../../src/core/projectLibrary';
import { testLibrary } from '../../src/core/testing';
import type { LibraryEvent } from '../ipc';
import { fromStoredPath, isInside, resolveAppPaths, toStoredPath, type PathInputs } from './appPaths';
import { atomicWrite } from './atomicWrite';
import { hashModel, loadLibraryFolderSync, modelFile, modelHashes, readModel } from './libraryFs';
import { folderNameFor, LibraryService, WRITE_DELAY_MS } from './libraryService';
import { parseRecovery, readProject, Recovery, recoveryText } from './projectFiles';
import { addRecent, parseSettingsFile, serializeSettingsFile, SettingsStore } from './settingsStore';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ffp-test-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function makeLibrary(root: string, name = 'mine', uuid = 'u-mine'): Promise<void> {
  for (const [rel, text] of Object.entries(libraryToFiles(newLibraryMeta(uuid, name), testLibrary()))) {
    await mkdir(join(root, rel, '..'), { recursive: true });
    await writeFile(join(root, rel), text);
  }
  await mkdir(join(root, 'models'), { recursive: true });
  await writeFile(join(root, 'models', 'R.obj'), 'v 0 0 0\n');
  await writeFile(join(root, 'models', 'R.mtl'), 'newmtl a\n');
}

describe('app paths', () => {
  const inputs = (over: Partial<PathInputs> = {}): PathInputs => ({
    env: {},
    platform: 'win32',
    isPackaged: true,
    execPath: join(dir, 'app', 'Freeform-Planner.exe'),
    resourcesPath: join(dir, 'app', 'resources'),
    appRoot: join(dir, 'app', 'resources', 'app.asar'),
    appData: join(dir, 'roaming'),
    ...over,
  });

  it('keeps data next to the executable', () => {
    const p = resolveAppPaths(inputs());
    expect(p.dataDir).toBe(join(dir, 'app', 'FreeformPlanner-data'));
    expect(p.dataDirFallback).toBe(false);
    expect(p.builtinLibrary).toBe(join(dir, 'app', 'resources', 'library', 'builtin'));
    expect(p.rendererDir).toBe(join(dir, 'app', 'resources', 'app.asar', 'dist'));
  });

  it('uses the folder of the AppImage', () => {
    const p = resolveAppPaths(inputs({ platform: 'linux', env: { APPIMAGE: join(dir, 'apps', 'FP.AppImage') } }));
    expect(p.dataDir).toBe(join(dir, 'apps', 'FreeformPlanner-data'));
  });

  it('falls back to the user profile when the folder is not writable', () => {
    const p = resolveAppPaths(inputs(), () => false);
    expect(p).toMatchObject({ dataDir: join(dir, 'roaming', 'Freeform-Planner'), dataDirFallback: true });
    const linux = resolveAppPaths(inputs({ platform: 'linux', env: { XDG_CONFIG_HOME: join(dir, 'cfg') } }), () => false);
    expect(linux.dataDir).toBe(join(dir, 'cfg', 'freeform-planner'));
  });

  it('FFP_DATA_DIR overrides everything (tests)', () => {
    expect(resolveAppPaths(inputs({ env: { FFP_DATA_DIR: join(dir, 'x') } })).dataDir).toBe(join(dir, 'x'));
  });

  it('stores paths inside the data folder relative to it', () => {
    const data = join(dir, 'data');
    expect(toStoredPath(data, join(data, 'libraries', 'A'))).toBe('libraries/A');
    expect(toStoredPath(data, join(dir, 'elsewhere'))).toBe(join(dir, 'elsewhere'));
    expect(fromStoredPath(data, 'libraries/A')).toBe(join(data, 'libraries', 'A'));
    expect(isInside(data, join(data, 'a', 'b'))).toBe(true);
    expect(isInside(data, join(data, '..', 'x'))).toBe(false);
  });
});

describe('atomic writes', () => {
  it('writes through a temporary file and leaves none behind', async () => {
    const file = join(dir, 'sub', 'a.json');
    await atomicWrite(file, 'one');
    await atomicWrite(file, 'two');
    expect(readFileSync(file, 'utf-8')).toBe('two');
    expect(readdirSync(join(dir, 'sub'))).toEqual(['a.json']);
  });
});

describe('settings', () => {
  it('parses leniently and round-trips with portable library paths', () => {
    const data = join(dir, 'data');
    const s = parseSettingsFile(JSON.stringify({ libraries: [{ path: 'libraries/A' }, { path: join(dir, 'B'), enabled: false }, 7], recentFiles: ['a', 3], watchLibraries: 'x' }), data);
    expect(s.libraries).toEqual([
      { path: join(data, 'libraries', 'A'), enabled: true },
      { path: join(dir, 'B'), enabled: false },
    ]);
    expect(s.recentFiles).toEqual(['a']);
    expect(s.watchLibraries).toBe(true);
    expect(JSON.parse(serializeSettingsFile(s, data)).libraries[0].path).toBe('libraries/A');
    expect(parseSettingsFile('{', data).libraries).toEqual([]);
  });

  it('keeps the ten most recent files, newest first', () => {
    let list: string[] = [];
    for (let i = 0; i < 12; i++) list = addRecent(list, `f${i}`);
    list = addRecent(list, 'f5');
    expect(list).toHaveLength(10);
    expect(list.slice(0, 2)).toEqual(['f5', 'f11']);
  });

  it('persists updates', async () => {
    const file = join(dir, 'settings.json');
    const store = new SettingsStore(file, dir);
    expect(store.firstRun).toBe(true);
    store.update({ openInNewWindow: false });
    await store.flush();
    expect(new SettingsStore(file, dir).get().openInNewWindow).toBe(false);
  });
});

describe('project files and recovery', () => {
  it('recovery files are project files with a recovery key', async () => {
    const text = recoveryText('{\n "formatVersion": 2\n}\n', 'C:\\p.ffp.json', 5);
    expect(JSON.parse(text)).toEqual({ recovery: { path: 'C:\\p.ffp.json', savedAt: 5 }, formatVersion: 2 });
    expect(parseRecovery('f', text)).toMatchObject({ path: 'C:\\p.ffp.json', savedAt: 5 });
    expect(parseRecovery('f', '{}')).toBeNull();

    const r = new Recovery(join(dir, 'recovery'));
    await r.write('a', '{"x":1}', null);
    await r.write('b', '{"x":2}', 'p');
    writeFileSync(join(dir, 'recovery', 'junk.ffp.json'), 'nope');
    const left = await r.leftovers(new Set(['a']));
    expect(left.map((l) => l.path)).toEqual(['p']);
    expect(existsSync(join(dir, 'recovery', 'junk.ffp.json'))).toBe(false);
    await r.clear('b');
    expect(await r.leftovers(new Set(['a']))).toEqual([]);
  });

  it('only opens json files', async () => {
    writeFileSync(join(dir, 'a.txt'), '{}');
    await expect(readProject(join(dir, 'a.txt'))).rejects.toThrow(/not a project file/);
    await expect(readProject(join(dir, 'missing.json'))).rejects.toThrow(/does not exist/);
  });
});

describe('library files on disk', () => {
  it('reads a library folder and its models', async () => {
    const root = join(dir, 'lib');
    await makeLibrary(root);
    const parsed = loadLibraryFolderSync(root);
    expect(parsed.items).toEqual(testLibrary());
    expect(parsed.models).toEqual(['models/R']);
    const model = (await readModel(root, 'models/R'))!;
    expect(model).toEqual({ obj: 'v 0 0 0\n', mtl: 'newmtl a\n' });
    // the shell and the core hash models the same way
    expect(hashModel(model)).toBe(modelHash(model));
    expect(await modelHashes(root, ['models/R', 'models/missing'])).toEqual({ 'models/R': modelHash(model) });
  });

  it('never resolves model paths outside the models folder', () => {
    expect(modelFile(dir, 'models/../library', 'obj')).toBeNull();
    expect(modelFile(dir, 'symbols/R', 'obj')).toBeNull();
    expect(modelFile(dir, 'models/sub/R', 'mtl')).toBe(join(dir, 'models', 'sub', 'R.mtl'));
  });

  it('makes folder names safe', () => {
    expect(folderNameFor('a/b:c?')).toBe('a_b_c_');
    expect(folderNameFor('name. ')).toBe('name');
    expect(folderNameFor('\u0001')).toBe('_');
  });
});

describe('library service', () => {
  let events: { window: number; event: LibraryEvent }[];
  let service: LibraryService;
  const builtin = () => join(dir, 'builtin');
  const mine = () => join(dir, 'mine');

  beforeEach(async () => {
    events = [];
    await makeLibrary(builtin(), 'builtin', 'u-builtin');
    await makeLibrary(mine());
  });
  afterEach(() => service?.dispose());

  async function start(watch = false, windows = [1, 2]) {
    service = new LibraryService({ builtinRoot: builtin(), windows: () => windows, send: (window, event) => events.push({ window, event }), watch });
    await service.init([{ path: mine(), enabled: true }]);
    // the initial model hashing reports to the windows on its own time: let it finish first
    await service.idle();
    return service.listFor(1).find((l) => l.scope === 'global')!.handle;
  }

  it('lists the built-in library (read-only) and the global libraries', async () => {
    await start();
    const list = service.listFor(1);
    expect(list.map((l) => [l.scope, l.readOnly, l.meta?.name])).toEqual([
      ['builtin', true, 'builtin'],
      ['global', false, 'mine'],
    ]);
    expect(() => service.write(1, 'builtin', 'parts', 'X', testLibrary().parts.RES)).toThrow(/read-only/);
  });

  it('writes edits after a short delay, atomically, and tells the other windows', async () => {
    const h = await start();
    const part = { ...testLibrary().parts.RES!, description: 'one' };
    service.write(1, h, 'parts', 'NEW', part);
    service.write(1, h, 'parts', 'NEW', { ...part, description: 'two' });
    const file = join(mine(), 'parts', 'NEW.json');
    expect(existsSync(file)).toBe(false);
    await wait(WRITE_DELAY_MS + 100);
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toMatchObject({ id: 'NEW', description: 'two' });
    // window 2 was told about both edits, window 1 (the editor) about none
    expect(events.filter((e) => e.event.type === 'items').map((e) => e.window)).toEqual([2, 2]);

    service.remove(1, h, 'parts', 'NEW');
    await service.flush();
    expect(existsSync(file)).toBe(false);
  });

  it('refuses invalid items and IDs', async () => {
    const h = await start();
    expect(() => service.write(1, h, 'parts', 'a b', testLibrary().parts.RES)).toThrow(/may only contain/);
    expect(() => service.write(1, h, 'parts', 'res', testLibrary().parts.RES)).toThrow(/only in case/);
    expect(() => service.write(1, h, 'parts', 'X', { name: 1 })).toThrow(/Invalid part X/);
    expect(() => service.write(1, 'nope', 'parts', 'X', {})).toThrow(/Unknown library/);
  });

  it('reports external changes and ignores its own writes (echo suppression)', async () => {
    const h = await start();
    service.write(1, h, 'parts', 'OWN', testLibrary().parts.RES);
    await service.flush();
    events.length = 0;
    const lib = service.get(h)!;
    await service.onDiskChange(lib, 'parts/OWN.json');
    expect(events).toEqual([]);

    writeFileSync(join(mine(), 'parts', 'EXT.json'), serializeItem('parts', { ...testLibrary().parts.RES!, id: 'EXT' }));
    await service.onDiskChange(lib, 'parts/EXT.json');
    expect(events.map((e) => e.event)).toContainEqual(expect.objectContaining({ type: 'items', external: true, changes: [expect.objectContaining({ id: 'EXT', conflict: false })] }));

    events.length = 0;
    writeFileSync(join(mine(), 'parts', 'EXT.json'), '{');
    await service.onDiskChange(lib, 'parts/EXT.json');
    const change = (events[0]!.event as Extract<LibraryEvent, { type: 'items' }>).changes[0]!;
    expect(change).toMatchObject({ item: null, error: { message: 'not valid JSON' } });
    expect(service.listFor(1).find((l) => l.handle === h)!.itemErrors).toHaveLength(1);
  });

  it('holds a waiting edit when the file changes on disk, until the user decides', async () => {
    const h = await start();
    const lib = service.get(h)!;
    service.write(1, h, 'parts', 'RES', { ...testLibrary().parts.RES!, description: 'mine' });
    writeFileSync(join(mine(), 'parts', 'RES.json'), serializeItem('parts', { ...testLibrary().parts.RES!, description: 'disk' }));
    await service.onDiskChange(lib, 'parts/RES.json');
    const items = events.filter((e) => e.event.type === 'items' && e.event.external);
    expect((items[0]!.event as Extract<LibraryEvent, { type: 'items' }>).changes[0]!.conflict).toBe(true);
    await wait(WRITE_DELAY_MS + 100);
    expect(readFileSync(join(mine(), 'parts', 'RES.json'), 'utf-8')).toContain('disk');
    service.resolveConflict(1, h, 'parts', 'RES', 'mine');
    await service.flush();
    expect(readFileSync(join(mine(), 'parts', 'RES.json'), 'utf-8')).toContain('mine');
  });

  it('watches folders when enabled', async () => {
    const h = await start(true);
    writeFileSync(join(mine(), 'parts', 'WATCHED.json'), serializeItem('parts', { ...testLibrary().parts.RES!, id: 'WATCHED' }));
    await vi.waitFor(() => expect(service.listFor(1).find((l) => l.handle === h)!.items.parts.WATCHED).toBeDefined(), { timeout: 3000 });
  });

  it('copies, writes and deduplicates models', async () => {
    const h = await start();
    expect(await service.copyModel('builtin', 'models/R', h, 'models/R')).toBe('models/R');
    expect(await service.writeModel(h, 'models/R', { obj: 'other', mtl: null })).toBe('models/R_2');
    expect(readFileSync(join(mine(), 'models', 'R_2.obj'), 'utf-8')).toBe('other');
    expect(await service.readModel('u-mine', 'models/R_2')).toEqual({ obj: 'other', mtl: null });
    const src = join(dir, 'import', 'Cube.obj');
    await mkdir(join(dir, 'import'));
    writeFileSync(src, 'v 1 1 1');
    expect(await service.importModel(h, src)).toBe('models/Cube');
    await expect(service.importModel(h, join(dir, 'x.stl'))).rejects.toThrow(/\.obj/);
  });

  it('project libraries are visible to their window only', async () => {
    await start();
    const proj = join(dir, 'proj');
    await makeLibrary(proj, 'proj', 'u-proj');
    await service.setProjectLibraries(1, [proj]);
    expect(service.listFor(1).map((l) => l.scope)).toEqual(['builtin', 'global', 'project']);
    expect(service.listFor(2).map((l) => l.scope)).toEqual(['builtin', 'global']);
    await service.releaseWindow(1);
    expect(service.listFor(1).map((l) => l.scope)).toEqual(['builtin', 'global']);
  });

  it('reports folders that are not libraries', async () => {
    await start();
    await service.setGlobalList([{ path: join(dir, 'nothing'), enabled: true }]);
    expect(service.listFor(1)[1]!.error).toMatch(/not a library folder/);
    expect(await LibraryService.check(join(dir, 'nothing'))).toMatch(/not a library folder/);
    const created = await LibraryService.createFolder(dir, 'New one');
    expect(await LibraryService.check(created)).toBeNull();
    expect(await LibraryService.createFolder(dir, 'New one')).toBe(join(dir, 'New one 2'));
    await mkdir(join(dir, 'empty'));
    expect(await LibraryService.createFolder(join(dir, 'empty'), 'empty', true)).toBe(join(dir, 'empty'));
    await expect(LibraryService.createFolder(join(dir, 'empty'), 'empty', true)).rejects.toThrow(/already a library/);
  });
});
