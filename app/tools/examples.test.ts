/** Keeps the shipped example project in sync with the file format.
 *
 * The example only has to load and save back unchanged. It links to models of the built-in
 * library instead of embedding them (the app embeds them when the user saves). Migration is
 * covered by src/library/library.test.ts (v0.1.1 airwires, format 1 and 2 golden fixtures).
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadProject, partStatus, saveProjectText } from '../src/core';
import { builtinLibrary } from '../src/library/testBuiltin';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

describe('example project', () => {
  const examplePath = join(root, 'examples', 'transistor-blinker.ffp.json');
  const { named, combined } = builtinLibrary();

  it('round-trips unchanged through load and save', () => {
    const text = readFileSync(examplePath, 'utf-8');
    const { project, warnings } = loadProject(JSON.parse(text) as unknown, combined, { builtin: named });
    expect(warnings).toEqual([]);
    expect(project.formatVersion).toBe(2);
    expect(saveProjectText(project)).toBe(text);
  });

  it('uses the current built-in parts', () => {
    const { project } = loadProject(JSON.parse(readFileSync(examplePath, 'utf-8')) as unknown, combined, { builtin: named });
    for (const key of Object.keys(project.library.parts)) expect(partStatus(project, combined, key), key).toBe('current');
  });
});
