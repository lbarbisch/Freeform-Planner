/** Project files and crash recovery files. */
import { readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { FileStamp, OpenedFile } from '../ipc';
import { atomicWrite } from './atomicWrite';

export const MAX_PROJECT_BYTES = 512 * 1024 * 1024;

export class ProjectFileError extends Error {}

export async function readProject(path: string): Promise<OpenedFile> {
  if (!/\.json$/i.test(path)) throw new ProjectFileError(`${path} is not a project file (.ffp.json or .json).`);
  const s = await stat(path).catch(() => null);
  if (!s?.isFile()) throw new ProjectFileError(`${path} does not exist.`);
  if (s.size > MAX_PROJECT_BYTES) throw new ProjectFileError(`${path} is too large.`);
  return { path, text: await readFile(path, 'utf-8') };
}

export async function writeProject(path: string, text: string): Promise<void> {
  await atomicWrite(path, text);
}

export async function stampOf(path: string): Promise<FileStamp | null> {
  const s = await stat(path).catch(() => null);
  return s ? { mtimeMs: s.mtimeMs, size: s.size } : null;
}

// ------------------------------------------------------------------ recovery

export interface RecoveryFile {
  file: string;
  /** the project's own file, null for untitled projects */
  path: string | null;
  savedAt: number;
  text: string;
}

/** A recovery file is the project file with an extra `recovery` key, so it is also a valid
 * project file. */
export function recoveryText(projectText: string, path: string | null, savedAt: number): string {
  const head = JSON.stringify({ recovery: { path, savedAt } }).slice(0, -1);
  const body = projectText.trimStart();
  return body.startsWith('{') && body.length > 2 ? `${head},${body.slice(1)}` : `${head}}`;
}

export function parseRecovery(file: string, text: string): RecoveryFile | null {
  try {
    const data = JSON.parse(text) as { recovery?: { path?: unknown; savedAt?: unknown } };
    const r = data.recovery;
    if (!r || typeof r.savedAt !== 'number') return null;
    return { file, path: typeof r.path === 'string' ? r.path : null, savedAt: r.savedAt, text };
  } catch {
    return null;
  }
}

export class Recovery {
  constructor(private dir: string) {}

  fileFor(key: string): string {
    return join(this.dir, `${key}.ffp.json`);
  }

  async write(key: string, projectText: string, path: string | null): Promise<void> {
    await atomicWrite(this.fileFor(key), recoveryText(projectText, path, Date.now()));
  }

  async clear(key: string): Promise<void> {
    await rm(this.fileFor(key), { force: true });
  }

  /** Recovery files left over from an earlier run (crash, power loss), newest first. Files of
   * `exceptKeys` (windows of this run) are skipped. */
  async leftovers(exceptKeys: Set<string> = new Set()): Promise<RecoveryFile[]> {
    const names = await readdir(this.dir).catch(() => [] as string[]);
    const out: RecoveryFile[] = [];
    for (const n of names) {
      if (!n.endsWith('.ffp.json') || exceptKeys.has(n.slice(0, -'.ffp.json'.length))) continue;
      const file = join(this.dir, n);
      const r = parseRecovery(file, await readFile(file, 'utf-8').catch(() => ''));
      if (r) out.push(r);
      else await rm(file, { force: true });
    }
    return out.sort((a, b) => b.savedAt - a.savedAt);
  }
}
