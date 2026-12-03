import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, queueDialog, stopApp, test } from './fixtures';
import { clickGrid, getProject, openApp, selectLibrary } from './helpers';

/** The library every fresh data folder starts with. */
const myParts = (dataDir: string) => join(dataDir, 'libraries', 'My parts');

async function flush(page: Page): Promise<void> {
  await page.evaluate(() => window.ffp!.libraries.flush());
}

async function newPartWithResistorSymbol(page: Page): Promise<void> {
  await page.keyboard.press('F3');
  await page.getByTestId('lib-new').click();
  await expect(page.getByTestId('part-editor')).toBeVisible();
  await page.getByTestId('part-name').fill('Thermistor');
  await page.getByTestId('part-name').press('Enter');
  await page.getByTestId('part-value').fill('NTC 10k');
  await page.getByTestId('part-value').press('Enter');
  // other libraries' items are referenced as name:ID
  await page.getByTestId('part-symbol').selectOption('builtin:RES');
}

test.describe('library editor', () => {
  test('create a part from built-in symbol and footprint, use it, and find it on disk', async ({ page, dataDir }) => {
    const errors = await openApp(page);
    await newPartWithResistorSymbol(page);
    await expect(page.getByTestId('issues')).toContainText('no footprint');
    await page.getByTestId('add-variant').click();
    await page.getByTestId('variant-0').getByLabel('Footprint', { exact: true }).selectOption('builtin:RESTHT_SHORT');
    await expect(page.getByText('No problems found')).toBeVisible();

    // the new part is available in the schematic right away, listed under its library
    await page.keyboard.press('F1');
    await expect(page.getByTestId('picker-library-My parts').getByTestId('part-NEW_PART')).toBeVisible();
    await page.getByTestId('part-NEW_PART').click();
    await clickGrid(page, 0, 0);
    await page.keyboard.press('Escape');
    const p = await getProject(page);
    const inst = Object.values(p.schematic.instances)[0]!;
    expect(inst).toMatchObject({ partId: 'NEW_PART', value: 'NTC 10k', ref: 'R1' });
    expect(p.library.parts.NEW_PART!.variants[0]!.footprintId).toBe('RESTHT_SHORT');
    expect(p.library.parts.NEW_PART!.origin).toMatchObject({ libraryName: 'My parts', id: 'NEW_PART' });
    expect(Object.keys(p.layout.placements)).toEqual([inst.id]);

    // written to the library folder: one file per item, references kept as written
    await flush(page);
    const file = JSON.parse(readFileSync(join(myParts(dataDir), 'parts', 'NEW_PART.json'), 'utf-8'));
    expect(file).toMatchObject({ id: 'NEW_PART', symbolId: 'builtin:RES', variants: [{ footprintId: 'builtin:RESTHT_SHORT' }] });
    expect(file.origin).toBeUndefined();
    expect(errors).toEqual([]);
  });

  test('symbol editor: add a pin, edit it, undo', async ({ page }) => {
    await openApp(page);
    await page.keyboard.press('F3');
    await page.getByRole('tab', { name: /Symbols/ }).click();
    await page.getByTestId('lib-new').click();
    await expect(page.getByTestId('symbol-canvas')).toBeVisible();

    await page.getByTestId('symtool-pin').click();
    const box = (await page.getByTestId('symbol-canvas').boundingBox())!;
    // canvas centre is the symbol origin; 24 px per grid unit
    await page.mouse.click(box.x + box.width / 2 - 24 * 6, box.y + box.height / 2 + 24 * 2);
    await expect(page.getByTestId('pin-props')).toBeVisible();
    await expect(page.getByTestId('pin-number')).toHaveValue('3');
    await page.getByTestId('pin-name').fill('EN');
    await page.getByTestId('pin-name').press('Enter');

    const sym = await page.evaluate(() => window.__ffp!.getState().library.symbols.NEW_SYMBOL!);
    expect(sym.pins[2]).toMatchObject({ number: '3', name: 'EN', at: [-6, 2], dir: 'right' });

    await page.getByRole('button', { name: 'Undo' }).click();
    const undone = await page.evaluate(() => window.__ffp!.getState().library.symbols.NEW_SYMBOL!);
    expect(undone.pins[2]!.name).toBe('');
  });

  test('refuses to delete a footprint that parts use', async ({ page }) => {
    await openApp(page);
    await page.keyboard.press('F3');
    await page.getByRole('tab', { name: /Footprints/ }).click();
    await page.getByTestId('lib-new').click();
    await page.getByRole('tab', { name: /Parts/ }).click();
    await page.getByTestId('lib-new').click();
    await page.getByTestId('add-variant').click();
    await page.getByTestId('variant-0').getByLabel('Footprint', { exact: true }).selectOption('NEW_FOOTPRINT');
    await page.getByRole('tab', { name: /Footprints/ }).click();
    await page.getByTestId('lib-item-NEW_FOOTPRINT').click();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('used by NEW_PART');
  });

  test('the built-in library is read-only; Duplicate into copies an item into your library', async ({ page }) => {
    await openApp(page);
    await selectLibrary(page, 'builtin');
    await expect(page.getByTestId('read-only-banner')).toBeVisible();
    await page.getByTestId('lib-item-RES').click();
    await expect(page.getByRole('button', { name: 'Delete', exact: true })).toBeDisabled();
    await expect(page.getByTestId('part-name')).toBeDisabled();

    await page.getByTestId('duplicate-into').selectOption({ label: 'My parts' });
    await expect(page.getByTestId('library-select')).toHaveValue(await page.evaluate(() => window.__ffp!.getState().libraries.find((l) => l.meta?.name === 'My parts')!.handle));
    await expect(page.getByTestId('part-group')).toHaveValue('Passives');
    await page.getByTestId('part-group').fill('Logic');
    await page.getByTestId('part-group').press('Enter');

    // both libraries have RES now: the combined list names them library:ID
    await page.keyboard.press('F1');
    const mine = page.getByTestId('picker-library-My parts');
    await expect(mine.locator('section', { has: page.getByRole('heading', { name: 'Logic' }) }).getByTestId('part-My parts:RES')).toBeVisible();
    await expect(page.getByTestId('part-builtin:RES')).toBeVisible();
  });

  test('renaming an ID renames the file and follows references', async ({ page, dataDir }) => {
    await openApp(page);
    await page.keyboard.press('F3');
    await page.getByRole('tab', { name: /Footprints/ }).click();
    await page.getByTestId('lib-new').click();
    await page.getByRole('tab', { name: /Parts/ }).click();
    await page.getByTestId('lib-new').click();
    await page.getByTestId('add-variant').click();
    await page.getByTestId('variant-0').getByLabel('Footprint', { exact: true }).selectOption('NEW_FOOTPRINT');
    await page.getByRole('tab', { name: /Footprints/ }).click();
    await page.getByTestId('lib-item-NEW_FOOTPRINT').click();
    await page.getByTestId('item-id').fill('TO92_BENT');
    await page.getByTestId('item-id').press('Enter');
    await expect(page.getByTestId('lib-item-TO92_BENT')).toBeVisible();
    await flush(page);
    const root = myParts(dataDir);
    expect(existsSync(join(root, 'footprints', 'TO92_BENT.json'))).toBe(true);
    expect(existsSync(join(root, 'footprints', 'NEW_FOOTPRINT.json'))).toBe(false);
    expect(JSON.parse(readFileSync(join(root, 'parts', 'NEW_PART.json'), 'utf-8')).variants[0].footprintId).toBe('TO92_BENT');

    // IDs are file names: invalid ones are refused
    await page.getByTestId('item-id').fill('a/b');
    await page.getByTestId('item-id').press('Enter');
    await expect(page.getByRole('alert')).toContainText('may only contain');
    await expect(page.getByTestId('item-id')).toHaveValue('TO92_BENT');
  });

  test('footprint: pick a built-in model (copied into the library) and type its rotation', async ({ page, dataDir }) => {
    await openApp(page);
    await page.keyboard.press('F3');
    await page.getByRole('tab', { name: /Footprints/ }).click();
    await page.getByTestId('lib-new').click();
    await page.getByTestId('footprint-model').selectOption('builtin:models/TO92');
    await expect(page.getByTestId('footprint-model')).toHaveValue('models/TO92');
    await page.getByTestId('model-rotation-z').fill('90');
    await page.getByTestId('model-rotation-z').press('Enter');
    const fp = await page.evaluate(() => window.__ffp!.getState().library.footprints['NEW_FOOTPRINT']!);
    expect(fp.model).toMatchObject({ kind: 'file', path: 'models/TO92' });
    expect(fp.modelRotation[2]).toBeCloseTo(Math.SQRT1_2);
    expect(fp.modelRotation[3]).toBeCloseTo(Math.SQRT1_2);
    expect(existsSync(join(myParts(dataDir), 'models', 'TO92.obj'))).toBe(true);
    expect(existsSync(join(myParts(dataDir), 'models', 'TO92.mtl'))).toBe(true);
  });

  test('import a model file into the library', async ({ page, app, dataDir }, testInfo) => {
    await openApp(page);
    const src = testInfo.outputPath('cube.obj');
    mkdirSync(testInfo.outputPath(), { recursive: true });
    writeFileSync(src, 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n');
    await page.keyboard.press('F3');
    await page.getByRole('tab', { name: /Footprints/ }).click();
    await page.getByTestId('lib-new').click();
    await queueDialog(app, { type: 'open', paths: [src] });
    await page.getByTestId('import-model').click();
    await expect(page.getByTestId('footprint-model')).toHaveValue('models/cube');
    expect(readFileSync(join(myParts(dataDir), 'models', 'cube.obj'), 'utf-8')).toContain('f 1 2 3');
  });

  test('library changes are on disk and load again after a restart', async ({ page, app, relaunch }) => {
    await openApp(page);
    await page.keyboard.press('F3');
    await page.getByTestId('lib-new').click();
    await flush(page);
    await stopApp(app);
    const next = await relaunch();
    await openApp(next.page);
    await next.page.keyboard.press('F3');
    await expect(next.page.getByTestId('lib-item-NEW_PART')).toBeVisible();
  });

  test('picks up items changed by other programs', async ({ page, dataDir }) => {
    await openApp(page);
    await page.keyboard.press('F3');
    const part = { id: 'EXTERNAL', name: 'Made elsewhere', description: '', symbolId: 'builtin:RES', defaultValue: '1k', variants: [] };
    writeFileSync(join(myParts(dataDir), 'parts', 'EXTERNAL.json'), JSON.stringify(part));
    await expect(page.getByTestId('lib-item-EXTERNAL')).toBeVisible();
    writeFileSync(join(myParts(dataDir), 'parts', 'BROKEN.json'), '{ not json');
    await expect(page.getByTestId('lib-broken-BROKEN')).toContainText('not valid JSON');
    // F5 reads everything again
    writeFileSync(join(myParts(dataDir), 'parts', 'EXTERNAL.json'), JSON.stringify({ ...part, name: 'Renamed elsewhere' }));
    await page.keyboard.press('F5');
    await expect(page.getByTestId('lib-item-EXTERNAL')).toContainText('Renamed elsewhere');
  });

  test('parts show when their library has a newer version, and can be updated', async ({ page }) => {
    await openApp(page);
    await newPartWithResistorSymbol(page);
    await page.keyboard.press('F1');
    await page.getByTestId('part-NEW_PART').click();
    await clickGrid(page, 0, 0);
    await page.keyboard.press('Escape');
    await clickGrid(page, 0, 0);
    await expect(page.getByTestId('instance-props')).toBeVisible();
    await expect(page.getByTestId('part-outdated')).toHaveCount(0);

    await page.keyboard.press('F3');
    await page.getByTestId('lib-item-NEW_PART').click();
    await page.getByTestId('part-value').fill('NTC 47k');
    await page.getByTestId('part-value').press('Enter');
    await page.keyboard.press('F1');
    await clickGrid(page, 0, 0);
    await expect(page.getByTestId('part-outdated')).toBeVisible();
    await page.getByTestId('update-part').click();
    await expect(page.getByTestId('part-outdated')).toHaveCount(0);
    expect((await getProject(page)).library.parts.NEW_PART!.defaultValue).toBe('NTC 47k');
  });

  test('library edits show up in the other windows right away', async ({ page, app }) => {
    await openApp(page);
    const opened = app.waitForEvent('window');
    await page.keyboard.press('Control+Shift+N');
    const second = await opened;
    await openApp(second);
    await page.keyboard.press('F3');
    await page.getByTestId('lib-new').click();
    await page.getByTestId('part-name').fill('Shared part');
    await page.getByTestId('part-name').press('Enter');
    await second.keyboard.press('F1');
    await expect(second.getByTestId('part-NEW_PART')).toContainText('Shared part');
  });

  test('libraries: create a new library and a project library', async ({ page, app }, testInfo) => {
    await openApp(page);
    const where = testInfo.outputPath('libs');
    mkdirSync(where, { recursive: true });
    await page.getByRole('button', { name: 'Edit' }).click();
    await page.getByTestId('menu-libraries').click();
    await queueDialog(app, { type: 'open', paths: [where] });
    await page.getByTestId('library-new').click();
    await page.getByTestId('prompt-input').fill('Sensors');
    await page.getByTestId('prompt-input').press('Enter');
    await expect(page.getByTestId('library-row-Sensors')).toBeVisible();
    expect(existsSync(join(where, 'Sensors', 'library.json'))).toBe(true);

    // project libraries need a saved project: their paths are relative to it
    await expect(page.getByTestId('project-library-add')).toBeDisabled();
    await page.keyboard.press('Escape');
    const projectFile = testInfo.outputPath('proj', 'p.ffp.json');
    mkdirSync(testInfo.outputPath('proj'), { recursive: true });
    await queueDialog(app, { type: 'save', path: projectFile });
    await page.keyboard.press('Control+s');
    await expect(page.getByTestId('file-name')).toHaveText('p.ffp.json');
    await page.getByRole('button', { name: 'Edit' }).click();
    await page.getByTestId('menu-libraries').click();
    const libDir = testInfo.outputPath('proj', 'lib');
    mkdirSync(libDir, { recursive: true });
    await queueDialog(app, { type: 'open', paths: [libDir] });
    await queueDialog(app, { type: 'message', response: 0 }); // create a library there
    await page.getByTestId('project-library-add').click();
    await expect(page.getByTestId('project-library-./lib')).toContainText('0 parts');
    expect((await getProject(page)).libraries).toEqual(['./lib']);
    await page.keyboard.press('Escape');
    await page.keyboard.press('F3');
    await expect(page.getByTestId('library-select').locator('option', { hasText: 'lib (project)' })).toHaveCount(1);
  });
});
