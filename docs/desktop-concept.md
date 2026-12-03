# Freeform-Planner Desktop: Concept

Status: implemented (all six phases). Based on the code at `16117ad` plus the working tree at that time; section 13 lists where the implementation differs from this plan.

## 1. Decisions taken

| Topic | Decision |
|---|---|
| Shell | **Electron** (bundled Chromium, so WebGL, WebHID for the SpaceMouse, and rendering are the same everywhere) |
| Web version | **Dropped.** Desktop only; GitHub Pages deploy and browser fallbacks are removed |
| Platforms | **Windows, Linux** |
| Distribution | **Portable build only** (no installer, no auto-update, no registry file association) |
| App data | **Next to the executable** (`FreeformPlanner-data/`), fallback to the user profile if that folder is read-only |
| Library storage | **Library folders**: one JSON file per item plus `models/` with OBJ/MTL |
| Library scope | **Global library list** (settings) **+ per-project libraries** |
| Built-in library | **Read-only, bundled**, updated with each release; "Duplicate into…" to modify |
| Library editing | **Written to disk immediately** (debounced, atomic) |
| External changes | **File watching, user-selectable**, on by default |
| Projects | **Self-contained** (embedded copies, as today) **+ origin link** to the source library item |
| Project library paths | **Relative to the project file** |
| Windows | **One project per window**, libraries shared |
| Migration | **No** migration of the browser-stored library or `*.library.json`; old project files must still open |
| Model formats | **OBJ/MTL only** |

## 2. Current state (relevant parts)

- `src/core/` is pure TypeScript (model, schemas, commands, file format). It **stays untouched in spirit**; only new pure modules are added.
- `src/app/persistence.ts`: IndexedDB key-value store (`library`, `settings`, `autosave.project`) + `<input type=file>` / `showSaveFilePicker` / download.
- `src/app/autosave.ts`: restores and persists library, settings and unsaved project.
- `src/app/fileActions.ts`: New / Open / Save / Open example, holding only a **file name** (no path).
- `src/library-ui/LibraryView.tsx`: one working `Library`, import/export `*.library.json`, reset to built-in.
- `src/layout3d/models.ts`: `ModelSource` = `asset` (fetched from `public/models` via URL) | `embedded` | `none`. The model picker list is generated at **build time** (`__MODEL_ASSETS__` in `vite.config.ts`).
- Library item IDs are **flat and global** (`RES`, `RES0603`, `BC847`). Parts reference symbols/footprints by these IDs; projects embed copies under the same IDs.
- SpaceMouse uses `navigator.hid` (WebHID).

## 3. Target architecture

```
┌──────────────────────────── Electron main process (Node) ────────────────────────────┐
│ AppPaths        resolves data dir (portable), built-in library dir                    │
│ SettingsStore   data/settings.json  (settings, global library list, recent files)     │
│ LibraryService  scans library folders, validates, writes items atomically, watches   │
│                 (toggle), broadcasts changes to all windows, suppresses own echoes    │
│ ProjectFiles    open/save dialogs, read/write .ffp.json, recovery files              │
│ WindowManager   one BrowserWindow per project, close/dirty handling, CLI args        │
│ Protocols       app://  -> renderer bundle      lib://<libId>/<path> -> model files   │
│ HidPermissions  auto-grants 3Dconnexion devices for WebHID                            │
└──────────────▲──────────────────────────────────────────────────────▲────────────────┘
               │ typed IPC (invoke + events), validated with zod      │
┌──────────────┴─────── preload (contextBridge: window.ffp) ──────────┴────────────────┐
│ narrow API only: no raw fs, no arbitrary paths from the renderer                      │
└──────────────▲───────────────────────────────────────────────────────────────────────┘
┌──────────────┴──────────── Renderer (existing React app) ────────────────────────────┐
│ src/core/            unchanged + new pure modules (libraryFolder, libraryRefs, v2)    │
│ src/app/host.ts      replaces persistence.ts: thin wrapper around window.ffp          │
│ src/app/store.ts     + libraries (multi), project path, project libraries            │
│ src/library-ui/      library manager, per-library tree, read-only built-in            │
└──────────────────────────────────────────────────────────────────────────────────────┘
```

### Repository layout

```
app/
  electron/                 NEW: main + preload (Node, own tsconfig)
    main.ts
    preload.ts
    ipc.ts                  channel names + zod schemas, shared with renderer (types only)
    services/appPaths.ts, settingsStore.ts, libraryService.ts, projectFiles.ts,
             windowManager.ts, protocols.ts, hid.ts, atomicWrite.ts
  src/                      renderer (as today)
  library/builtin/          NEW: built-in library as a library folder (replaces
                            src/library/builtin.library.json + public/models)
  electron-builder.yml      NEW
```

Build: Vite keeps building the renderer. `electron/` is bundled with Vite's library mode or esbuild (two entries: `main`, `preload`). I'd skip `electron-vite`, since plain Vite plus a small esbuild script is enough and keeps the toolchain close to today's. `npm run dev` starts Vite and launches Electron pointing at the dev server, with a reload on main-process changes.

### Security baseline

- `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, strict CSP (no remote content at all).
- The renderer never sends arbitrary paths for writing. It refers to **library IDs + item IDs** or to **paths it received from a dialog / the recent list**. The main process checks every path against registered library roots and known project files.
- All IPC payloads are validated with zod in the main process (zod is already a dependency).
- Navigation and `window.open` are blocked; external links open in the system browser.

## 4. Portable build and app data

### Packaging (electron-builder)

| OS | Target | Notes |
|---|---|---|
| Windows | **zip** of the unpacked app (`Freeform-Planner.exe` + resources) | I recommend this over the single-file `portable` exe target. That target unpacks itself to `%TEMP%` on every launch, which takes several seconds and makes "next to the exe" ambiguous (it exposes `PORTABLE_EXECUTABLE_DIR` for that). |
| Linux | **AppImage** + **tar.gz** | AppImage needs FUSE on some distros, so the tar.gz is the fallback. Data dir for AppImage: next to the `.AppImage` file (`$APPIMAGE`). |

Unsigned builds: Windows SmartScreen will warn ("More info ▸ Run anyway"). This is acceptable for a portable tool; signing can be added later.

### Data directory

Resolved once at startup **before `app.whenReady()`**, then `app.setPath('userData', dataDir)` so Chromium's own caches and logs also stay inside it:

1. `<exe dir>/FreeformPlanner-data/` (Windows zip, Linux tar.gz) or `<dir of .AppImage>/FreeformPlanner-data/`
2. if not writable: `%APPDATA%/Freeform-Planner` or `~/.config/freeform-planner`, with a one-time notice

```
FreeformPlanner-data/
  settings.json        app settings (today's Settings) + library list + recent files + window bounds
  recovery/<uuid>.ffp.json   unsaved work per window (replaces IndexedDB autosave)
  libraries/           default location for new user libraries (optional, user can pick any folder)
  chromium/            Electron userData internals
```

**Portable paths:** library paths in `settings.json` that lie inside the portable folder are stored **relative to the data dir**, so the whole folder can move (USB stick, other drive letter). Others are stored absolute.

## 5. Library folders

### Format

```
MyLibrary/
  library.json
  symbols/   RES.json  LED.json …
  footprints/ RES0603.json …
  parts/     RES_0603.json …
  models/    RES0603.obj  RES0603.mtl  (subfolders allowed)
```

`library.json`:
```json
{ "kind": "freeform-planner-library-folder", "formatVersion": 2,
  "id": "6f1c…-uuid", "name": "My parts", "description": "" }
```

- The **file name is the item ID** (`symbols/RES.json` ⇔ symbol `RES`). The ID field inside the file is redundant but kept for validation, and a mismatch is a warning.
- Item schemas are today's `symbolDefSchema` / `footprintDefSchema` / `partDefSchema` with two changes:
  - new `ModelSource` kind: `{ kind: 'file', path: 'models/RES0603' }`, resolved **relative to the library folder**. `asset` disappears (see built-in below); `embedded` stays for projects only.
  - **cross-library references**: `symbolId` / `footprintId` may be `ID` (same library) or `<libraryName>:ID` (e.g. `builtin:RES`), so a user part can use a built-in symbol without copying it.
- JSON written with stable key order and 1-space indent (as today), so it diffs cleanly in git.
- **ID rules** (new validation, since IDs are now file names): `[A-Za-z0-9_.+-]`, no Windows-reserved names (`CON`, `AUX`, `NUL`, …), and **unique case-insensitively** (Windows file systems are case-insensitive).
- A pure module `src/core/libraryFolder.ts` converts between `{ relativePath → text }` maps and a `LibrarySet`. It is fully unit-testable without a file system, and the main process only does I/O.

### Built-in library

- Moves from `src/library/builtin.library.json` + `public/models/` to `app/library/builtin/` in the folder format, shipped as `resources/library/builtin` (via `extraResources`).
- Always loaded, **read-only**: editors show it but disable editing; the action is "Duplicate into ▸ <library>".
- Replaces the build-time `__MODEL_ASSETS__` list: the model picker lists the `models/` of the library being edited (plus built-in).
- `withNewBuiltins()` in `autosave.ts` is no longer needed, because the built-in library is never copied.

### Global and project libraries

- **Global list** in settings: ordered list of `{ path, enabled }`. A library manager dialog (Edit ▸ Libraries…) can add an existing folder, create a new one, remove it from the list (files stay), reorder, and enable or disable entries.
- **Project libraries**: listed in the project file as paths **relative to the project file** (`"./lib"`, `"../shared/power"`). They are loaded when the project opens and unloaded when its window closes, and are only visible in that window.
- Library names must be unique within a window (needed for `name:ID` references). If two loaded libraries share a name, the second one is shown with an error and not used until renamed.
- The part picker and library view group items **by library** (then by part group, as today). The library view gets a library selector or tree in place of the single working library.

### Editing: written immediately

- Every committed edit (`applyLibrary`) is sent to the main process, which writes **only the changed item files**, debounced per item (~300 ms), using an **atomic write** (write `X.json.tmp`, then rename).
- New item ⇒ new file; delete ⇒ file removed (after the existing usage check `removeItem`); rename ID ⇒ rename file + update references **within that library** (refs from other libraries are reported as warnings).
- Imported OBJ/MTL (footprint editor) are **copied into the library's `models/`** instead of being embedded as text.
- Undo/redo stays in memory per window, and an undo is simply another write. If an item changes from outside (another window or an external edit), that item's undo entries are dropped to avoid overwriting newer data.
- Library-level settings no longer needed: "Reset to built-in", "Import/Export library" are removed.

### Watching (selectable)

- Setting **"Watch library folders for external changes"** (default **on**), plus **Edit ▸ Reload libraries** (F5), which is always available.
- Implementation: `fs.watch(dir, { recursive: true })` (supported on Windows and on Linux since Node 20), with changes debounced and coalesced per item. I'd use `chokidar` only if `fs.watch` proves unreliable on network shares.
- **Echo suppression**: the service remembers the content hash of everything it wrote, and events whose file hash matches are ignored.
- On a change: re-parse the item, validate, and broadcast `library:changed` to all windows. If the item is open in an editor with a pending (not yet flushed) edit, show a conflict banner: "Changed on disk: Reload / Keep mine".
- Invalid files never break loading: the item is listed with an error badge and the parse message.
- **Within the app**, writes from one window are always broadcast to the other windows, whether or not watching is on. The toggle only affects *external* changes.

## 6. Projects

### File format v2

```json
{
  "formatVersion": 2,
  "kind": "freeform-planner-project",
  "name": "Blinker",
  "libraries": ["./lib"],
  "library": {
    "symbols":    { "RES": { …, "origin": { "library": "<uuid>", "libraryName": "builtin", "id": "RES" } } },
    "footprints": { "RES0603": { …, "model": { "kind": "model", "ref": "sha256-ab12…" }, "origin": … } },
    "parts":      { … }
  },
  "models": { "sha256-ab12…": { "obj": "…", "mtl": "…" } },
  "schematic": { … }, "layout": { … }
}
```

- **Still self-contained**: everything needed to open the project is inside it, including models. That changes one thing from today: built-in models (`asset`) are also embedded, since the built-in library may change between versions. To keep files small, models are **stored once in `models` by content hash** and footprints refer to them.
- **origin** on every embedded item = library UUID + name at embed time + item ID. This enables:
  - an **"out of date" marker** (embedded content ≠ current library content, compared canonically) in the part list and properties panel
  - **Update from library** for a selection or for all parts, which replaces today's all-or-nothing `updateFromLibrary`
  - a "**Source library missing**" hint when the origin library isn't loaded. The project still works from its embedded copies.
- **ID collisions** between libraries: embedded keys stay plain IDs when unique. If a second library brings the same ID, the embed is keyed `name:ID` (e.g. `mylib:RES`). The origin tells them apart.
- **Migration v1 → v2** in `fileFormat.ts` (golden corpus rule): no `libraries`, items get `origin` guessed (ID exists in built-in ⇒ built-in, else none), `asset` models resolved from the built-in library and embedded, `embedded` models moved into `models`. Add a v2 fixture; v0 and v1 fixtures must keep loading.

### File handling

- Real **paths**: the store holds `filePath` (not only a file name). Save writes in place, Save As uses the native dialog, and both use atomic writes.
- Native dialogs via `dialog.showOpenDialog / showSaveDialog` (main process).
- **Recent files** (File ▸ Open recent, last 10, stored in settings).
- **Open from command line / drag onto the exe**: `Freeform-Planner.exe project.ffp.json`. No registry association, since the build is portable.
- **Drag & drop** a `.ffp.json` onto a window opens it (in a new window if the current one has a project).
- Window title: `● Blinker.ffp.json — Freeform-Planner`, where the dot marks unsaved changes.
- **Close with unsaved changes**: a native dialog (Save / Don't save / Cancel) replaces `window.confirm`.
- **Detect external modification of the open project** (e.g. git checkout): on window focus, compare mtime/hash. If it changed: "Reload from disk?" (with unsaved changes: "Reload and discard / Keep mine").
- **Crash recovery**: the debounced autosave (today in `autosave.ts`) writes `recovery/<windowId>.ffp.json` containing the original path. On startup, any recovery files left over are offered: "Restore unsaved work from …". The file is deleted on clean save/close.
- Open example: the example ships in `resources/examples/` and opens as untitled, as today.
- Optional, cheap, and helpful since there is no library migration: **"Copy parts to library…"**, which extracts embedded items from the open project into a chosen library folder. Existing projects already contain every user part they use, so this partly covers the dropped migration.

## 7. Multiple windows

- File ▸ New window (Ctrl+Shift+N); Open while the current window has a project opens a **new window** (configurable: replace / new window).
- Opening a file already open in another window focuses that window instead.
- Libraries live in the **main process** (LibraryService is the source of truth for disk state). Each window holds a renderer copy, updated via `library:changed` events, so the existing synchronous `getState().library` reads keep working.
- Settings changes are broadcast to all windows.
- The app quits when the last window closes (Linux and Windows convention).

## 8. Platform specifics

- **SpaceMouse (WebHID)**: Electron requires `session.setDevicePermissionHandler` + `select-hid-device` handler. The plan is to auto-select devices with vendor ID `0x256f` (3Dconnexion) and `0x046d` (older Logitech-made models), so the "Connect SpaceMouse" click becomes automatic on start. **Linux**: hidraw access needs a udev rule. Ship `70-spacemouse.rules` in the tar.gz/AppImage docs with instructions.
- **Menus**: keep the existing in-app menu bar (it is view-aware via `viewMenus`) and hide Electron's native menu (`Menu.setApplicationMenu(null)`), but register the accelerators that Chromium would otherwise swallow. Native menus could come later and aren't needed for Windows/Linux.
- **Keyboard**: F5/Ctrl+R must not reload the page (reuse F5 for "Reload libraries"); disable DevTools shortcut in release builds.
- **Window state**: size, position and maximized state per window are restored from settings.

## 9. What gets removed or replaced

| Today | Desktop |
|---|---|
| `persistence.ts` IndexedDB kv | `host.ts` → IPC; settings/recovery in data dir |
| `pickTextFile`, `saveTextFile`, `downloadBlob` | native dialogs + direct writes (downloadBlob stays only if OBJ export still uses it; better: save dialog) |
| `autosave.ts` library/settings persistence | LibraryService / SettingsStore |
| single working `Library` + history | multiple libraries, per-window undo |
| Import/Export/Reset library buttons | Library manager, "Duplicate into", "Copy parts to library" |
| `public/models` + `asset` ModelSource + `__MODEL_ASSETS__` | `library/builtin/models` + `file` ModelSource |
| GitHub Pages deploy, web zip release | portable Windows zip, Linux AppImage + tar.gz |
| Playwright on Chromium/Firefox/WebKit | Playwright `_electron` on Windows + Linux runners |
| `window.confirm` dialogs | native message boxes via IPC |

## 10. Testing and CI

- **Unit (Vitest, node)**: `libraryFolder.ts`, reference resolution (`name:ID`), v1→v2 migration, model dedupe, origin/out-of-date comparison. Coverage thresholds as today, since all of this sits in `core`.
- **Main-process services (Vitest)** against temporary directories: atomic writes, echo suppression, watcher debounce, path validation (reject paths outside roots), data-dir fallback.
- **E2E**: `@playwright/test` with `_electron.launch()` against the packaged (unpacked) app, run on `windows-latest` and `ubuntu-latest` (`xvfb-run` on Linux). Tests use a temp data dir via an env var (`FFP_DATA_DIR`) and temp library folders, and IPC dialogs are stubbed via a test-only hook so no real dialogs open.
- **Screenshot baselines** per platform (win32, linux) as today.
- **Golden corpus**: existing v0/v1 fixtures + new v2 project + a fixture library folder.
- **Release workflow**: tag `vX.Y.Z` → CI builds and tests → release job attaches `Freeform-Planner-vX.Y.Z-win-x64.zip`, `…-linux-x86_64.AppImage`, `…-linux-x64.tar.gz`. Building happens in CI on each OS (electron-builder can't reliably cross-build Windows on Linux without Wine).

## 11. Implementation phases

Each phase ends in a working, tested app.

1. **Shell**: add `electron/`, `app://` protocol, the existing app running unchanged inside Electron (IndexedDB still works there), portable packaging, CI matrix with Electron e2e smoke tests. Remove Pages deploy.
2. **Files and settings**: `host.ts`, native dialogs, real paths, recent files, title/dirty/close handling, CLI/drag-and-drop open, data dir + settings.json, recovery files. Remove IndexedDB.
3. **Library folders**: folder format + `libraryFolder.ts`, built-in library converted to a folder (a one-off script, since the source is the repo's own JSON), LibraryService (load, write immediately, atomic), `file` models via `lib://`, library manager, read-only built-in, "Duplicate into", ID validation.
4. **Project v2**: `libraries`, `origin`, model dedupe, v1→v2 migration + fixtures, out-of-date markers, selective update, project libraries, "Copy parts to library".
5. **Watching and multi-window**: watcher with toggle and echo suppression, conflict banner, WindowManager, broadcast, focus-existing-window, external change detection for open projects.
6. **Polish**: SpaceMouse auto-permission + udev docs, window state, README rewrite (desktop install, data folder, library format), screenshots.

Rough size: phases 1–2 are small to medium, 3–4 are the bulk, 5–6 are medium.

## 12. Risks and open points

| Risk / open point | Mitigation / proposal |
|---|---|
| **Projects grow larger** because built-in models are now embedded too | Hash-deduped `models` section; OBJ text compresses well if needed later (`.ffp.json` could become optional `.ffpz`) |
| **Cross-library refs** (`builtin:RES`) break if a library is renamed | Library rename in the manager offers to rewrite references in all loaded libraries; unresolved refs show as validation errors |
| Write-immediately + git = half-finished items committed | Accepted by decision; validation badges make broken items visible |
| `fs.watch` on network drives / WSL paths is unreliable | Manual reload always available; optional polling fallback |
| Case-insensitive file names on Windows | ID validation enforces case-insensitive uniqueness |
| Unsigned Windows exe → SmartScreen warning | Documented; code signing later if needed |
| AppImage needs FUSE | tar.gz alongside |
| Electron download size (~100 MB zipped ~90 MB) | Accepted with the Electron choice |
| Data dir next to exe on a read-only location (e.g. `C:\Program Files`) | Automatic fallback to user profile + notice |

## 13. Implementation notes

Where the implementation differs from the plan above, or fills in details it left open:

- **Model files in projects:** in memory, embedded footprints may still point at a library model (`{ kind: 'file', path, library: <uuid> }`); the texts are read from the library and embedded when the project is saved. Format 1 `asset` models become such links to the built-in library, so old projects show their models immediately and are self-contained after the next save.
- **Built-in models in user libraries:** picking a built-in model for a footprint of another library copies the OBJ/MTL into that library's `models/`, so library folders stay self-contained. There is no cross-library model reference.
- **Runtime handles:** the main process identifies loaded libraries by a handle (`builtin`, `lib1`, …) in IPC and `lib://` URLs; `lib://` also accepts the library UUID, which is what embedded footprints store.
- **Recovery files** are project files with an extra `recovery: { path, savedAt }` key (`recovery/<window-key>.ffp.json`), so they can also be opened by hand.
- **Conflicts:** when an item changes on disk while an edit of it is still waiting to be written, the main process holds the edit and the library view shows "Reload / Keep mine".
- **Window state:** the size, position and maximized state of the last window is remembered; further windows open offset from the previous one.
- **Example project** is stored in format 2 with links to built-in models (small file); the format 2 fixture embeds small stand-in models.
- **No app icon yet:** electron-builder needs PNG/ICO icons; the default Electron icon is used until they are added.
- **Shortcuts:** Ctrl+N new project, Ctrl+Shift+N new window, Ctrl+W close window, F5 reload libraries. Ctrl+R never reloads the page; DevTools only in development (F12) or with `FFP_DEVTOOLS=1`.
