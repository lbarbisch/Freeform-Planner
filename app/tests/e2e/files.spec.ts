import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, queueDialog, shownDialogs, stopApp, test } from './fixtures';
import { getProject, openApp, placeParts } from './helpers';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures');

test.describe('files', () => {
  test('save, start over and open the saved file again', async ({ page, app }, testInfo) => {
    await openApp(page);
    await placeParts(page, 'RES', [
      [0, 0],
      [10, 0],
    ]);
    const original = await getProject(page);

    const file = testInfo.outputPath('blinker.ffp.json');
    await queueDialog(app, { type: 'save', path: file });
    await page.keyboard.press('Control+s');
    await expect(page.getByTestId('file-name')).toHaveText('blinker.ffp.json');
    await expect.poll(() => page.title()).toBe('blinker.ffp.json — Freeform-Planner');
    // saved files are self-contained: library models are embedded once, by content
    const saved = JSON.parse(readFileSync(file, 'utf-8'));
    expect(saved.formatVersion).toBe(2);
    expect(Object.keys(saved.models).length).toBeGreaterThan(0);
    expect(saved.library.footprints.RESTHT.model.kind).toBe('model');
    expect(saved.library.parts.RES.origin.libraryName).toBe('builtin');

    // Ctrl+S again writes in place, without a dialog
    await placeParts(page, 'RES', [[20, 0]]);
    await expect.poll(() => page.title()).toBe('● blinker.ffp.json — Freeform-Planner');
    await page.keyboard.press('Control+s');
    await expect.poll(() => Object.keys(JSON.parse(readFileSync(file, 'utf-8')).schematic.instances).length).toBe(3);
    expect((await shownDialogs(app)).filter((d) => d.type === 'save')).toHaveLength(1);

    await page.getByRole('button', { name: 'File' }).click();
    await page.getByTestId('menu-new').click();
    expect(Object.keys((await getProject(page)).schematic.instances)).toHaveLength(0);

    await queueDialog(app, { type: 'open', paths: [file] });
    await page.keyboard.press('Control+o');
    await expect.poll(async () => Object.keys((await getProject(page)).schematic.instances).length).toBe(3);
    const reopened = await getProject(page);
    expect(reopened.schematic.instances.i1).toEqual(original.schematic.instances.i1);
    expect(reopened.layout).toMatchObject({ placements: { i1: original.layout.placements.i1 } });
    expect(reopened.library.footprints.RESTHT!.model.kind).toBe('embedded');
    await expect(page.getByTestId('file-name')).toHaveText('blinker.ffp.json');

    // recent files
    await page.getByRole('button', { name: 'File' }).click();
    await expect(page.getByTestId('menu-recent-0')).toHaveText('blinker.ffp.json');
  });

  test('opens a converted v0.1.x project', async ({ page, app }) => {
    await openApp(page);
    await queueDialog(app, { type: 'open', paths: [join(fixtures, 'v0.1.1-transistor-blinker.legacy.json')] });
    await page.getByRole('button', { name: 'File' }).click();
    await page.getByTestId('menu-open').click();
    await expect(page.getByTestId('statusbar')).toContainText('12 parts · 8 nets · 4 wires');
    // an import: saving asks for a new file instead of overwriting the .json
    expect((await page.evaluate(() => window.__ffp!.getState().filePath))).toBeNull();
  });

  test('opens format 1 projects', async ({ page, app }) => {
    await openApp(page);
    await queueDialog(app, { type: 'open', paths: [join(fixtures, 'v2.0-transistor-blinker.ffp.json')] });
    await page.keyboard.press('Control+o');
    await expect(page.getByTestId('statusbar')).toContainText('12 parts');
    const p = await getProject(page);
    expect(p.formatVersion).toBe(2);
    expect(p.library.parts.RES!.origin?.libraryName).toBe('builtin');
  });

  test('shows a readable error for invalid files', async ({ page, app }, testInfo) => {
    await openApp(page);
    const broken = testInfo.outputPath('broken.json');
    writeFileSync(broken, '{"formatVersion": 2}');
    await queueDialog(app, { type: 'open', paths: [broken] });
    await page.keyboard.press('Control+o');
    await expect(page.getByRole('alert')).toContainText('Could not open broken.json');
  });

  test('offers to restore unsaved work after a crash', async ({ page, app, relaunch, dataDir }) => {
    await openApp(page);
    await placeParts(page, 'CAP', [[0, 0]]);
    await expect.poll(() => existsSync(join(dataDir, 'recovery')) && readdirCount(join(dataDir, 'recovery'))).toBe(1);
    await stopApp(app, { crash: true });

    // test mode answers the "Restore your unsaved work?" box with its default: Restore
    const next = await relaunch();
    await openApp(next.page);
    await expect(next.page.getByText(/Restored unsaved work/)).toBeVisible();
    expect(Object.values((await getProject(next.page)).schematic.instances).map((i) => i.ref)).toEqual(['C1']);
    expect((await shownDialogs(next.app)).map((d) => d.message)).toContainEqual(expect.stringMatching(/did not close properly/));
    await expect.poll(() => next.page.title()).toMatch(/^● /);
  });

  test('asks before closing a window with unsaved changes', async ({ page, app }) => {
    await openApp(page);
    await placeParts(page, 'CAP', [[0, 0]]);
    await queueDialog(app, { type: 'message', response: 2 }); // Cancel
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
    await expect.poll(async () => (await shownDialogs(app)).map((d) => d.message)).toContainEqual(expect.stringMatching(/Save changes to Untitled/));
    expect(app.windows()).toHaveLength(1);
    await expect(page.getByTestId('schematic')).toBeVisible();
  });

  test('opens a project in a new window when this one has a project', async ({ page, app }, testInfo) => {
    await openApp(page);
    await placeParts(page, 'CAP', [[0, 0]]);
    const file = testInfo.outputPath('other.ffp.json');
    writeFileSync(file, readFileSync(join(fixtures, 'format2-transistor-blinker.ffp.json')));
    await queueDialog(app, { type: 'open', paths: [file] });
    const opened = app.waitForEvent('window');
    await page.keyboard.press('Control+o');
    const second = await opened;
    await openApp(second);
    await expect(second.getByTestId('file-name')).toHaveText('other.ffp.json');
    // this window keeps its own project
    expect(Object.keys((await getProject(page)).schematic.instances)).toHaveLength(1);

    // opening the same file again focuses its window instead of opening another one
    await queueDialog(app, { type: 'open', paths: [file] });
    await page.keyboard.press('Control+o');
    await page.waitForTimeout(500);
    expect(app.windows()).toHaveLength(2);
  });

  test('notices when the open project changes on disk', async ({ page, app }, testInfo) => {
    await openApp(page);
    const file = testInfo.outputPath('changing.ffp.json');
    writeFileSync(file, readFileSync(join(fixtures, 'format2-transistor-blinker.ffp.json')));
    await queueDialog(app, { type: 'open', paths: [file] });
    await page.keyboard.press('Control+o');
    await expect(page.getByTestId('file-name')).toHaveText('changing.ffp.json');

    const data = JSON.parse(readFileSync(file, 'utf-8'));
    writeFileSync(file, JSON.stringify({ ...data, name: 'Changed elsewhere' }));
    await queueDialog(app, { type: 'message', response: 0 }); // Reload
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page.getByTestId('project-name')).toHaveValue('Changed elsewhere');
  });
});

function readdirCount(dir: string): number {
  return readdirSync(dir).filter((n) => n.endsWith('.ffp.json')).length;
}
