/** The built-in library folder, loaded from disk for tests and tools (Node.js only). */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadLibraryFolderSync } from '../../electron/services/libraryFs';
import { combineLibraries, type LibrarySet, type NamedLibrary, type ParsedLibraryFolder } from '../core';

export const builtinFolder = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'library', 'builtin');

let cached: { parsed: ParsedLibraryFolder; named: NamedLibrary; combined: LibrarySet } | null = null;

export function builtinLibrary(): { parsed: ParsedLibraryFolder; named: NamedLibrary; combined: LibrarySet } {
  if (!cached) {
    const parsed = loadLibraryFolderSync(builtinFolder);
    const named = { uuid: parsed.meta.id, name: parsed.meta.name, items: parsed.items };
    cached = { parsed, named, combined: combineLibraries([named]) };
  }
  return cached;
}
