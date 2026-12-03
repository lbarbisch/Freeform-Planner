/** Reading library folders from disk. Parsing itself is done by the pure src/core/libraryFolder. */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { LIBRARY_META_FILE, parseLibraryFolder, type ParsedLibraryFolder } from '../../src/core/libraryFolder';
import { LIBRARY_KINDS, type EmbeddedModel } from '../../src/core/model';
import { modelHashInput } from '../../src/core/projectLibrary';
import { isInside } from './appPaths';

function toRel(p: string): string {
  return p.split(sep).join('/');
}

async function listModels(root: string): Promise<string[]> {
  try {
    const entries = (await readdir(join(root, 'models'), { recursive: true })) as string[];
    return entries.filter((f) => /\.(obj|mtl)$/i.test(f)).map((f) => `models/${toRel(f)}`);
  } catch {
    return [];
  }
}

/** All files the library format knows, as relative path -> text. */
export async function readLibraryFiles(root: string): Promise<{ files: Record<string, string>; modelFiles: string[] }> {
  const files: Record<string, string> = {};
  files[LIBRARY_META_FILE] = await readFile(join(root, LIBRARY_META_FILE), 'utf-8');
  for (const kind of LIBRARY_KINDS) {
    let names: string[];
    try {
      names = (await readdir(join(root, kind))).filter((n) => n.toLowerCase().endsWith('.json'));
    } catch {
      continue;
    }
    await Promise.all(
      names.map(async (n) => {
        files[`${kind}/${n}`] = await readFile(join(root, kind, n), 'utf-8');
      }),
    );
  }
  return { files, modelFiles: await listModels(root) };
}

export async function loadLibraryFolder(root: string): Promise<ParsedLibraryFolder> {
  const { files, modelFiles } = await readLibraryFiles(root);
  return parseLibraryFolder(files, modelFiles);
}

/** Synchronous variant for tests and tools. */
export function loadLibraryFolderSync(root: string): ParsedLibraryFolder {
  const files: Record<string, string> = { [LIBRARY_META_FILE]: readFileSync(join(root, LIBRARY_META_FILE), 'utf-8') };
  for (const kind of LIBRARY_KINDS) {
    let names: string[];
    try {
      names = readdirSync(join(root, kind)).filter((n) => n.toLowerCase().endsWith('.json'));
    } catch {
      continue;
    }
    for (const n of names) files[`${kind}/${n}`] = readFileSync(join(root, kind, n), 'utf-8');
  }
  let modelFiles: string[] = [];
  try {
    modelFiles = (readdirSync(join(root, 'models'), { recursive: true }) as string[]).map((f) => `models/${toRel(f)}`);
  } catch {
    /* no models */
  }
  return parseLibraryFolder(files, modelFiles);
}

/** Absolute path of a model file of a library; null when the path leaves the models folder. */
export function modelFile(root: string, modelPath: string, ext: 'obj' | 'mtl'): string | null {
  const rel = modelPath.replace(/\\/g, '/');
  if (!rel.startsWith('models/') || rel.split('/').includes('..')) return null;
  const abs = resolve(root, `${rel}.${ext}`);
  return isInside(join(root, 'models'), abs) ? abs : null;
}

export async function readModel(root: string, modelPath: string): Promise<EmbeddedModel | null> {
  const objFile = modelFile(root, modelPath, 'obj');
  const mtlFile = modelFile(root, modelPath, 'mtl');
  if (!objFile || !mtlFile) return null;
  try {
    const obj = await readFile(objFile, 'utf-8');
    const mtl = await readFile(mtlFile, 'utf-8').catch(() => null);
    return { obj, mtl };
  } catch {
    return null;
  }
}

/** Same value as modelHash() of the core for the same texts. */
export function hashModel(model: EmbeddedModel): string {
  return `sha256-${createHash('sha256').update(modelHashInput(model.obj, model.mtl), 'utf8').digest('hex')}`;
}

const hashCache = new Map<string, { stamp: string; hash: string }>();

/** Content hashes of the given models (cached by modification time and size). */
export async function modelHashes(root: string, models: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const m of models) {
    const objFile = modelFile(root, m, 'obj');
    const mtlFile = modelFile(root, m, 'mtl');
    if (!objFile || !mtlFile) continue;
    try {
      const [a, b] = await Promise.all([stat(objFile), stat(mtlFile).catch(() => null)]);
      const stampKey = `${a.mtimeMs}:${a.size}:${b?.mtimeMs ?? '-'}:${b?.size ?? '-'}`;
      const cached = hashCache.get(objFile);
      if (cached?.stamp === stampKey) {
        out[m] = cached.hash;
        continue;
      }
      const model = await readModel(root, m);
      if (!model) continue;
      const hash = hashModel(model);
      hashCache.set(objFile, { stamp: stampKey, hash });
      out[m] = hash;
    } catch {
      /* missing file: no hash */
    }
  }
  return out;
}
