# Freeform-Planner

**Freeform-Planner** is a desktop app (Windows, Linux) for planning freeform / point-to-point electronic circuits. Draw a schematic, place the components in 3D space and follow the airwires until everything is connected.

**[Download a release](https://github.com/lbarbisch/Freeform-Planner/releases)**

![3D layout of the transistor blinker example](docs/layout.png)

![Schematic of the transistor blinker example](docs/schematic.png)

<!-- Photo of the finished blinker: add docs/built-blinker.jpg, then remove this comment's markers.
![The transistor blinker, built freeform](docs/built-blinker.jpg)
-->

*Example: a two-transistor LED blinker. Open it in the app with **File ▸ Open example**.*

---

## Workflow

1. **Schematic** (F1): pick parts from the library list and connect pins with wires, net labels or power symbols.
2. **3D Layout** (F2): parts appear on a staging grid as soon as they are placed in the schematic. Arrange them; yellow airwires show what still has to be connected (minimum spanning tree per net). Turn airwires into wires as you go.
3. **Library** (F3): create symbols, footprints (import an OBJ/MTL model and click on it to place pin anchors) and parts that link a symbol to one or more footprint variants.
4. **Save** (Ctrl+S) writes a `.ffp.json` project. Projects contain copies of the parts they use, including their 3D models, so they open the same way on any machine. Unsaved work is also kept in a recovery file and offered again after a crash.

## Installation

The app is portable: there is no installer and nothing is written outside its folder.

- **Windows:** download `Freeform-Planner-vX.Y.Z-win-x64.zip`, unpack it anywhere (also onto a USB stick) and start `Freeform-Planner.exe`. The build is not signed, so SmartScreen may warn the first time: *More info ▸ Run anyway*.
- **Linux:** download `Freeform-Planner-vX.Y.Z-linux-x86_64.AppImage`, make it executable (`chmod +x`) and start it. If your distribution has no FUSE, use the `…-linux-x64.tar.gz` instead and start `Freeform-Planner` from the unpacked folder.
- **SpaceMouse:** connects automatically. On Linux it needs read access to the device: copy `resources/linux/70-spacemouse.rules` (inside the tar.gz, or `--appimage-extract` the AppImage) to `/etc/udev/rules.d/`, run `sudo udevadm control --reload-rules && sudo udevadm trigger` and re-plug the device.

Projects open from *File ▸ Open*, the recent files list, by dropping a `.ffp.json` onto a window, or from the command line / by dropping it onto the program: `Freeform-Planner.exe project.ffp.json`. Each project has its own window (*File ▸ New window*, Ctrl+Shift+N).

### Data folder

Settings, the library list, recent files and recovery files live in `FreeformPlanner-data/` next to the program (next to the `.AppImage` on Linux), so the whole folder can be moved. If that folder is not writable (e.g. under `C:\Program Files`), the app uses `%APPDATA%\Freeform-Planner` or `~/.config/freeform-planner` instead; *Help ▸ About* shows which one is used.

```
FreeformPlanner-data/
  settings.json        settings, library list, recent files, window size
  recovery/            unsaved work of open windows
  libraries/My parts/  the library created on first start
  chromium/            internal files of the browser engine
```

### Libraries

A library is a folder with one JSON file per item, so it works well with git and can be shared:

```
My parts/
  library.json          { "kind": "freeform-planner-library-folder", "formatVersion": 2, "id": "<uuid>", "name": "My parts" }
  symbols/RES.json      the file name is the item ID
  footprints/RES0603.json
  parts/RES_0603.json
  models/RES0603.obj    3D models (OBJ + MTL), subfolders allowed
```

- Changes in the library editor are saved to the folder immediately. Changes made by other programs (an editor, `git pull`) are picked up automatically; *Edit ▸ Reload libraries* (F5) reads everything again.
- *Edit ▸ Libraries…* adds existing library folders, creates new ones, and enables, disables or orders them. A project can also bring its own libraries (paths relative to the project file); they are loaded while the project is open.
- The **built-in** library ships with the app and is read-only. *Duplicate into* copies an item into one of your libraries. Parts can use symbols and footprints of other libraries by name: `builtin:RES`.
- A part in a project shows when its library has a newer version (*Update from library*), and *File ▸ Copy parts to library…* copies parts out of a project into a library.
- IDs may contain letters, digits and `_ . + -` and must differ in more than upper/lower case (they are file names).

### 3D layout

| Action | Keys |
|---|---|
| Select | Left click (Shift/Ctrl adds) |
| Translate X / Y / Z | `6` / `4` — `9` / `1` — `8` / `2` |
| Rotate X / Y / Z | `W` / `S` — `D` / `A` — `E` / `Q` |
| Reset rotation | `R` |
| Next footprint variant | `F` |
| Insert wire | select an airwire, then `I` |
| Remove wire | `Del` |
| Gizmo move / toggle move–rotate | `T` / `G` |
| Orbit / pan / zoom | right drag / middle drag / wheel |
| Frame all | `Home` |
| SpaceMouse | connects automatically (Linux: see Installation) |

### Schematic

| Action | Keys |
|---|---|
| Wire tool / net label / back to select | `W` / `L` / `Esc` |
| Rotate / mirror / delete | `R` / `X` / `Del` |
| Wire corner direction | `/` |
| Move | drag (connected wires follow) |
| Box select | drag on empty space |
| Pan / zoom / fit | right or middle drag / wheel / `Home` |
| Edit reference or label | double-click |

Undo / redo with Ctrl+Z / Ctrl+Y. The 3D layout keys and step sizes are configurable under *Edit ▸ Settings*; press `?` in the app for the full list.

### Opening v0.1.x projects

v0.1.x was a Python app that imported KiCad netlists and saved pickled `.ffps` files. To open such a project, convert it once with [`tools/convert_legacy.py`](https://github.com/lbarbisch/Freeform-Planner/blob/1db7ecdab07c903b90681c81f6830689cbfbe8ba/tools/convert_legacy.py) from the last commit that still contained it, then open the resulting `.json` in the app:

```sh
python tools/convert_legacy.py project my-project.ffps my-project.json
```

The schematic is generated: one net label per connected pin, carrying the old net names. Positions, rotations, footprint choices and wires are kept.

The Python app itself is available from the [v0.1.1 release](https://github.com/lbarbisch/Freeform-Planner/releases/tag/v0.1.1).

---

## Development

Requires Node.js 24. Everything lives in [`app/`](app/). The app is an Electron shell around a React renderer.

```sh
cd app
npm ci
npm run dev              # Vite dev server + Electron, restarted when electron/ changes
npm run check            # everything CI runs: typecheck, lint, unit tests, build, end-to-end tests
npm run package          # portable build for this OS in app/release/ (zip, or AppImage + tar.gz)
```

During development the data folder is `app/.dev-data/`; `FFP_DATA_DIR=<folder>` uses another one.

| Command | What it does |
|---|---|
| `npm test` | unit tests (Vitest) |
| `npm run coverage` | unit tests with coverage thresholds |
| `npm run e2e` | Playwright tests driving the desktop app (`npm run build` first; `FFP_E2E_EXECUTABLE` tests a packaged app) |
| `npm run e2e:update` | update screenshot baselines (review the image diff before committing) |

### Architecture

```
app/electron/        main process: data folder, settings, library folders (load, write,
                     watch), project and recovery files, windows, app:// and lib:// protocols;
                     preload.ts exposes a narrow, typed API (window.ffp), ipc.ts the contract
app/src/core/        pure TypeScript, no DOM/React/Three.js (enforced by tsconfig + lint)
                     data model + schemas, netlist derivation, airwires, edit commands,
                     undo history, file format + migrations, library folders and
                     cross-library references, OBJ writer
app/src/schematic/   SVG schematic editor
app/src/layout3d/    Three.js 3D layout, model loading, SpaceMouse (WebHID)
app/src/library-ui/  symbol, footprint and part editors
app/src/app/         renderer shell: store, menus, files, session (sync with the main process)
app/library/builtin/ built-in library (library folder, with the 3D models)
app/examples/        the example project
app/fixtures/        golden corpus: files of every released format version
app/tests/e2e/       Playwright end-to-end and screenshot tests (Electron)
```

- **The project data is the single source of truth.** Views only render it; every edit is a pure function `project → project`, which also gives undo/redo.
- **The netlist is derived** from the schematic (wires, junctions, labels, power symbols) every time, so the 3D layout always matches the schematic.
- **Coordinates:** 3D is right-handed, Y up, millimetres (same as Three.js). The schematic uses a 1.27 mm grid with y pointing down.

### How releases are kept safe

- **CI** runs on every push and pull request: typecheck, lint, unit tests with coverage thresholds, then on Windows and on Linux it packages the app and runs the end-to-end tests against that exact build. Each run uploads the packages as artifacts you can download and try.
- **Golden corpus:** `app/fixtures/` holds project files of every released format version. Every build must still load them, and the v0.1.1 example must produce the same airwires the Python version computed.
- **Example project:** `app/examples/` must load without warnings and save back unchanged.
- **Screenshot tests** catch rendering changes. Baselines are stored per platform under `app/tests/e2e/__screenshots__/`. The first CI run on Linux uploads missing baselines as the `screenshot-baselines-Linux` artifact; commit them to make the comparison strict.
- **Release:** push a tag `vX.Y.Z`. CI builds the tag with that version (shown in Help ▸ About); `app/package.json` does not need to be changed. Once CI has passed on that tag, the release workflow publishes exactly the tested packages on GitHub Releases: `Freeform-Planner-vX.Y.Z-win-x64.zip`, `…-linux-x86_64.AppImage` and `…-linux-x64.tar.gz`.
- Format changes need a migration in `app/src/core/fileFormat.ts` and a new fixture. Bug fixes come with a regression test.

---

## Disclaimer
I've used AI (Copilot, Claude) extensively to get this project to a usable state.
That point in time is clearly visible in the commit logs.
