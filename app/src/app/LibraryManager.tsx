/** Edit > Libraries…: the global library list, the project's libraries, and File > Copy parts to
 * library…. */
import { useMemo, useState } from 'react';
import { naturalCompare, partStatus, renameLibraryRefs } from '../core';
import { Modal, PromptDialog } from './Dialog';
import { copyPartsToLibrary } from './fileActions';
import { errorMessage, host, type LibraryInfo } from './host';
import { apply, applyLibrary, fileModelHash, getState, notify, shadowedLibraries, useApp } from './store';

const NO_ENTRIES: { path: string; enabled: boolean }[] = [];

const samePath = (a: string, b: string) => {
  const n = (p: string) => p.replace(/[\\/]+$/, '').replace(/\\/g, '/');
  return n(a).toLowerCase() === n(b).toLowerCase();
};

function counts(l: LibraryInfo): string {
  if (!l.enabled) return 'disabled';
  if (l.error) return 'not loaded';
  const n = (k: keyof LibraryInfo['items']) => Object.keys(l.items[k]).length;
  return `${n('parts')} parts · ${n('symbols')} symbols · ${n('footprints')} footprints`;
}

function LibraryRow({ lib, shadowed, children }: { lib: LibraryInfo | undefined; shadowed: boolean; children?: React.ReactNode }) {
  const [renaming, setRenaming] = useState(false);
  if (!lib) return null;
  const name = lib.meta?.name ?? lib.path.split(/[\\/]/).pop();
  const rename = async (newName: string) => {
    setRenaming(false);
    const old = lib.meta?.name;
    if (!old || newName === old) return;
    if (getState().libraries.some((l) => l.meta?.name === newName)) return notify('error', `There is already a library named "${newName}".`);
    try {
      await host.libraries.rename(lib.handle, newName);
      // references like old:RES in other libraries follow the rename
      for (const other of getState().libraries) {
        if (other.readOnly || other.error || !other.enabled) continue;
        applyLibrary((items) => renameLibraryRefs(items, old, newName), null, other.handle);
      }
    } catch (e) {
      notify('error', `Could not rename the library: ${errorMessage(e)}`);
    }
  };
  return (
    <li className="library-row" data-testid={`library-row-${name}`}>
      <div className="library-row-main">
        {children}
        <span>
          <strong>{name}</strong>
          {lib.readOnly && !lib.error && <span className="badge">read-only</span>}
          {lib.error && <span className="badge error">error</span>}
          {shadowed && <span className="badge error">name in use</span>}
          <br />
          <small className="muted" title={lib.path}>
            {lib.path}
          </small>
          <br />
          <small className="muted">{counts(lib)}</small>
          {lib.error && (
            <>
              <br />
              <small className="warning">{lib.error}</small>
            </>
          )}
          {shadowed && (
            <>
              <br />
              <small className="warning">Another library has the same name; rename one of them to use this library.</small>
            </>
          )}
        </span>
      </div>
      <div className="library-row-actions">
        {!lib.readOnly && lib.meta && (
          <button onClick={() => setRenaming(true)} data-testid={`library-rename-${name}`}>
            Rename…
          </button>
        )}
        <button onClick={() => void host.libraries.reveal(lib.handle)} disabled={!!lib.error}>
          Show folder
        </button>
      </div>
      {renaming && <PromptDialog title="Rename library" label="Name (used in references like name:ID)" initial={lib.meta?.name ?? ''} onSubmit={(v) => void rename(v)} onCancel={() => setRenaming(false)} />}
    </li>
  );
}

export function LibraryManager({ onClose }: { onClose: () => void }) {
  const libraries = useApp((s) => s.libraries);
  const entries = useApp((s) => s.appSettings?.libraries ?? NO_ENTRIES);
  const projectLibs = useApp((s) => s.history.present.libraries);
  const filePath = useApp((s) => s.filePath);
  const shadowed = useMemo(() => shadowedLibraries(libraries), [libraries]);
  const [creating, setCreating] = useState(false);
  const builtin = libraries.find((l) => l.scope === 'builtin');
  const infoFor = (path: string) => libraries.find((l) => samePath(l.path, path));

  const run = async (what: string, f: () => Promise<unknown>) => {
    try {
      await f();
    } catch (e) {
      notify('error', `${what}: ${errorMessage(e)}`);
    }
  };
  const setList = (next: typeof entries) => run('Could not change the library list', () => host.libraries.setGlobalList(next));
  const move = (i: number, d: -1 | 1) => {
    const next = [...entries];
    const [e] = next.splice(i, 1);
    next.splice(i + d, 0, e!);
    void setList(next);
  };

  const addProjectLibrary = () =>
    run('Could not add the project library', async () => {
      const rel = await host.libraries.pickProjectLibrary();
      if (rel && !projectLibs.includes(rel)) apply((p) => ({ ...p, libraries: [...p.libraries, rel] }));
    });

  return (
    <Modal title="Libraries" onClose={onClose} wide>
      <div className="library-manager" data-testid="library-manager">
        <section>
          <h3>Libraries of all projects</h3>
          <p className="muted">Library folders on this computer. Items are saved to their folder as soon as you change them. Order matters only for names: a library whose name is already used is not loaded.</p>
          <ul className="library-rows">
            <LibraryRow lib={builtin} shadowed={false} />
            {entries.map((e, i) => (
              <LibraryRow key={e.path} lib={infoFor(e.path) ?? { ...builtin!, handle: '', path: e.path, scope: 'global', enabled: e.enabled, error: e.enabled ? 'Loading…' : null, meta: null, readOnly: true }} shadowed={!!infoFor(e.path) && shadowed.has(infoFor(e.path)!.handle)}>
                <input type="checkbox" checked={e.enabled} title="Use this library" aria-label={`Use ${e.path}`} onChange={(ev) => void setList(entries.map((x, j) => (j === i ? { ...x, enabled: ev.target.checked } : x)))} />
                <span className="row-buttons">
                  <button className="icon" onClick={() => move(i, -1)} disabled={i === 0} aria-label="Move up">
                    ↑
                  </button>
                  <button className="icon" onClick={() => move(i, 1)} disabled={i === entries.length - 1} aria-label="Move down">
                    ↓
                  </button>
                  <button className="icon" title="Remove from the list (the folder is kept)" aria-label={`Remove ${e.path}`} onClick={() => void run('Could not remove the library', () => host.libraries.removeFromList(e.path))}>
                    ×
                  </button>
                </span>
              </LibraryRow>
            ))}
          </ul>
          <div className="actions">
            <button onClick={() => setCreating(true)} data-testid="library-new">
              New library…
            </button>
            <button onClick={() => void run('Could not add the library', () => host.libraries.addExisting())} data-testid="library-add">
              Add existing folder…
            </button>
          </div>
        </section>
        <section>
          <h3>Libraries of this project</h3>
          <p className="muted">Folders stored with the project (paths relative to the project file), loaded while the project is open.</p>
          {!filePath && <p className="muted">Save the project first to add project libraries.</p>}
          <ul className="library-rows">
            {projectLibs.map((rel) => {
              const info = libraries.find((l) => l.scope === 'project' && filePath && samePath(l.path, joinPath(filePath, rel)));
              return (
                <li key={rel} className="library-row" data-testid={`project-library-${rel}`}>
                  <div className="library-row-main">
                    <span>
                      <strong>{info?.meta?.name ?? rel}</strong> <small className="muted">{rel}</small>
                      <br />
                      <small className={info?.error ? 'warning' : 'muted'}>{info ? (info.error ?? counts(info)) : filePath ? 'Loading…' : 'Not loaded (untitled project)'}</small>
                    </span>
                  </div>
                  <div className="library-row-actions">
                    <button onClick={() => apply((p) => ({ ...p, libraries: p.libraries.filter((x) => x !== rel) }))}>Remove</button>
                  </div>
                </li>
              );
            })}
          </ul>
          <div className="actions">
            <button onClick={() => void addProjectLibrary()} disabled={!filePath} data-testid="project-library-add">
              Add project library…
            </button>
          </div>
        </section>
        <div className="actions">
          <button className="primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
      {creating && (
        <PromptDialog
          title="New library"
          label="Name"
          initial="My library"
          onCancel={() => setCreating(false)}
          onSubmit={(name) => {
            setCreating(false);
            void run('Could not create the library', () => host.libraries.create(name));
          }}
        />
      )}
    </Modal>
  );
}

/** Resolves a project library path (relative to the project file) for display. */
function joinPath(projectFile: string, rel: string): string {
  const parts = projectFile.replace(/\\/g, '/').split('/');
  parts.pop();
  for (const seg of rel.replace(/\\/g, '/').split('/')) {
    if (seg === '..') parts.pop();
    else if (seg && seg !== '.') parts.push(seg);
  }
  return parts.join('/');
}

export function CopyPartsDialog({ onClose }: { onClose: () => void }) {
  const project = useApp((s) => s.history.present);
  const library = useApp((s) => s.library);
  const libraries = useApp((s) => s.libraries);
  const targets = libraries.filter((l) => !l.readOnly && !l.error && l.enabled);
  const parts = useMemo(() => Object.values(project.library.parts).sort((a, b) => naturalCompare(a.name, b.name)), [project]);
  const [target, setTarget] = useState(targets[0]?.handle ?? '');
  // parts made elsewhere (no source library here) are selected by default
  const [selected, setSelected] = useState<Set<string>>(() => new Set(parts.filter((p) => partStatus(project, library, p.id, fileModelHash) !== 'current').map((p) => p.id)));
  const toggle = (id: string) => setSelected((s) => (s.has(id) ? new Set([...s].filter((x) => x !== id)) : new Set([...s, id])));

  return (
    <Modal title="Copy parts to library" onClose={onClose}>
      <p className="muted">Copies parts of this project, with their symbols, footprints and 3D models, into a library folder. Use it to get parts from projects made elsewhere into your own library.</p>
      {!parts.length && <p className="muted">The project has no parts.</p>}
      <ul className="check-list" data-testid="copy-parts-list">
        {parts.map((p) => (
          <li key={p.id}>
            <label className="field check">
              <input type="checkbox" checked={selected.has(p.id)} onChange={() => toggle(p.id)} data-testid={`copy-part-${p.id}`} />
              <span>
                {p.name} <small className="muted">{p.origin ? `from ${p.origin.libraryName}` : 'no source library'}</small>
              </span>
            </label>
          </li>
        ))}
      </ul>
      <label className="field">
        <span>Into library</span>
        <select value={target} onChange={(e) => setTarget(e.target.value)} data-testid="copy-parts-target">
          {targets.map((l) => (
            <option key={l.handle} value={l.handle}>
              {l.meta?.name}
            </option>
          ))}
        </select>
      </label>
      {!targets.length && <p className="warning">There is no writable library. Create one in Edit → Libraries….</p>}
      <div className="actions">
        <button onClick={onClose}>Cancel</button>
        <button
          className="primary"
          disabled={!target || !selected.size}
          data-testid="copy-parts-ok"
          onClick={() => {
            onClose();
            void copyPartsToLibrary(target, [...selected]);
          }}
        >
          Copy {selected.size} part{selected.size === 1 ? '' : 's'}
        </button>
      </div>
    </Modal>
  );
}
