import { useEffect, useMemo, useState } from 'react';
import {
  duplicateItem,
  emptyLibrarySet,
  groupParts,
  naturalCompare,
  newFootprint,
  newPart,
  newSymbol,
  qualifiedRef,
  removeItem,
  renameItem,
  retargetPart,
  scopeFor,
  uniqueId,
  upsert,
  validateFootprint,
  validatePart,
  validateSymbol,
  type FootprintDef,
  type LibraryItem,
  type LibraryKind,
  type PartDef,
} from '../core';
import { errorMessage, host, type LibraryInfo } from '../app/host';
import { applyLibrary, notify, redoLibrary, setActiveLibrary, undoLibrary, usableLibraries, useApp } from '../app/store';
import { updatePartsFromLibrary } from '../app/fileActions';
import { reloadLibraries, resolveConflict } from '../app/session';
import { LibraryManager } from '../app/LibraryManager';
import { TextField } from '../app/fields';
import { isTypingTarget } from '../app/keyboard';
import { SymbolPreview } from '../schematic/SymbolGraphics';
import { FootprintEditor } from './FootprintEditor';
import { PartEditor } from './PartEditor';
import { SymbolEditor } from './SymbolEditor';

const TABS: { kind: LibraryKind; label: string }[] = [
  { kind: 'parts', label: 'Parts' },
  { kind: 'symbols', label: 'Symbols' },
  { kind: 'footprints', label: 'Footprints' },
];

const NO_ITEMS = emptyLibrarySet();

const libraryName = (l: LibraryInfo) => l.meta?.name ?? l.path.split(/[\\/]/).pop() ?? l.path;

export function LibraryView() {
  const libraries = useApp((s) => s.libraries);
  const activeHandle = useApp((s) => s.activeLibrary);
  const conflicts = useApp((s) => s.libraryConflicts);
  const history = useApp((s) => (s.activeLibrary ? s.libraryHistories[s.activeLibrary] : undefined));
  const { lib, items, usable, named, scope } = useMemo(() => {
    const lib = libraries.find((l) => l.handle === activeHandle);
    const items = lib?.items ?? NO_ITEMS;
    const usable = usableLibraries(libraries);
    const named = usable.find((u) => u.info.handle === activeHandle)?.named;
    // what items of this library can reference: its own items and name:ID of the others
    const scope = named ? scopeFor(usable.map((u) => u.named), named) : items;
    return { lib, items, usable, named, scope };
  }, [libraries, activeHandle]);
  const readOnly = !lib || lib.readOnly;
  const writable = libraries.filter((l) => !l.readOnly && !l.error && l.enabled);
  const [kind, setKind] = useState<LibraryKind>('parts');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [manager, setManager] = useState(false);

  // parts are listed by group, symbols and footprints in one list
  const sections = useMemo(() => {
    const q = query.trim().toLowerCase();
    const match = (i: { id: string; name: string; group?: string }) => !q || `${i.id} ${i.name} ${i.group ?? ''}`.toLowerCase().includes(q);
    if (kind === 'parts') return groupParts(scope, Object.values(items.parts).filter(match)).map((g) => ({ title: g.group, items: g.parts as { id: string; name: string }[] }));
    const list = Object.values(items[kind] as Record<string, { id: string; name: string }>)
      .filter(match)
      .sort((a, b) => naturalCompare(a.name, b.name));
    return [{ title: null, items: list }];
  }, [items, scope, kind, query]);
  const broken = (lib?.itemErrors ?? []).filter((e) => e.kind === kind);

  const issueCount = (id: string): number => {
    if (kind === 'parts') return validatePart(scope, items.parts[id]!).length;
    if (kind === 'symbols') return validateSymbol(items.symbols[id]!).length;
    return validateFootprint(items.footprints[id]!).length;
  };

  const current = selectedId !== null && selectedId in items[kind];
  const brokenSelected = selectedId !== null && !current ? broken.find((e) => e.id === selectedId) : undefined;
  const conflict = conflicts.find((c) => c.handle === activeHandle);

  // library undo/redo while this view is open
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target) || !(e.ctrlKey || e.metaKey)) return;
      const k = e.key.toLowerCase();
      if (k === 'z' && !e.shiftKey) undoLibrary();
      else if (k === 'y' || (k === 'z' && e.shiftKey)) redoLibrary();
      else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  const create = () => {
    let item: LibraryItem = kind === 'parts' ? newPart(items) : kind === 'symbols' ? newSymbol(items) : newFootprint(items);
    // a library without symbols of its own: use another library's (name:ID)
    if (kind === 'parts' && !(item as PartDef).symbolId) {
      const symbolId = Object.keys(scope.symbols).sort(naturalCompare)[0];
      if (!symbolId) return notify('error', 'There is no symbol yet: create a symbol first.');
      item = { ...(item as PartDef), symbolId };
    }
    applyLibrary((l) => upsert(l, kind, item as never));
    setSelectedId(item.id);
  };

  const duplicate = () => {
    if (!selectedId) return;
    const r = duplicateItem(items, kind, selectedId);
    if (r.id) {
      applyLibrary(() => r.library);
      setSelectedId(r.id);
    }
  };

  /** References from other libraries (name:ID) to an item of this library. */
  const foreignUsers = (id: string): string[] => {
    if (!lib?.meta || kind === 'parts') return [];
    const ref = qualifiedRef(lib.meta.name, id);
    return usable
      .filter((u) => u.info.handle !== lib.handle)
      .flatMap((u) =>
        Object.values(u.named.items.parts)
          .filter((p) => (kind === 'symbols' ? p.symbolId === ref : p.variants.some((v) => v.footprintId === ref)))
          .map((p) => `${u.named.name}:${p.id}`),
      );
  };

  const remove = () => {
    if (!selectedId) return;
    const r = removeItem(items, kind, selectedId);
    if (r.error) return notify('error', `Cannot delete: ${r.error}`);
    const others = foreignUsers(selectedId);
    if (others.length) return notify('error', `Cannot delete: "${selectedId}" is used by ${others.join(', ')}`);
    applyLibrary(() => r.library);
    setSelectedId(null);
  };

  const rename = (to: string): false | void => {
    if (!selectedId || to === selectedId || readOnly) return false;
    const r = renameItem(items, kind, selectedId, to);
    if (r.error) {
      notify('error', r.error);
      return false;
    }
    const others = foreignUsers(selectedId);
    applyLibrary(() => r.library);
    setSelectedId(to);
    if (others.length) notify('warning', `${others.join(', ')} still refer to the old ID "${selectedId}".`);
  };

  /** Copies the selected item into another library: references become name:ID where needed and
   * model files are copied along. */
  const duplicateInto = async (targetHandle: string) => {
    const target = libraries.find((l) => l.handle === targetHandle);
    const targetNamed = usable.find((u) => u.info.handle === targetHandle)?.named;
    if (!selectedId || !lib || !target || !targetNamed || !named) return;
    const source = items[kind][selectedId] as LibraryItem;
    const id = uniqueId(selectedId, target.items[kind]);
    let copy: LibraryItem = { ...source, id };
    try {
      if (kind === 'parts') copy = retargetPart(copy as PartDef, usable.map((u) => u.named), named, targetNamed);
      if (kind === 'footprints' && (copy as FootprintDef).model.kind === 'file') {
        const fp = copy as FootprintDef;
        const path = await host.libraries.copyModel(lib.handle, (fp.model as { path: string }).path, targetHandle);
        copy = { ...fp, model: { kind: 'file', path } };
      }
    } catch (e) {
      return notify('error', `Could not copy ${selectedId}: ${errorMessage(e)}`);
    }
    applyLibrary((l) => upsert(l, kind, copy as never), null, targetHandle);
    setActiveLibrary(targetHandle);
    setSelectedId(id);
    notify('info', `Copied ${selectedId} into ${libraryName(target)} as ${id}.`);
  };

  return (
    <div className="library-view">
      <div className="toolbar" role="toolbar" aria-label="Library">
        <label className="library-select">
          <span>Library</span>
          <select
            value={activeHandle ?? ''}
            onChange={(e) => {
              setActiveLibrary(e.target.value);
              setSelectedId(null);
            }}
            data-testid="library-select"
          >
            {libraries
              .filter((l) => l.enabled)
              .map((l) => (
                <option key={l.handle} value={l.handle}>
                  {libraryName(l)}
                  {l.scope === 'project' ? ' (project)' : ''}
                  {l.readOnly ? ' (read-only)' : ''}
                  {l.error ? ' (error)' : ''}
                </option>
              ))}
          </select>
        </label>
        <button onClick={() => undoLibrary()} disabled={!history?.past.length} title="Undo library change (Ctrl+Z)">
          Undo
        </button>
        <button onClick={() => redoLibrary()} disabled={!history?.future.length} title="Redo library change (Ctrl+Y)">
          Redo
        </button>
        <span className="sep" />
        <button onClick={() => setManager(true)} data-testid="open-library-manager">
          Libraries…
        </button>
        <button onClick={() => void reloadLibraries()} title="Read all libraries from disk again (F5)">
          Reload
        </button>
        <button onClick={() => lib && void host.libraries.reveal(lib.handle)} disabled={!lib || !!lib.error}>
          Show folder
        </button>
        <span className="sep" />
        <button onClick={() => updatePartsFromLibrary()} title="Replace the part copies stored in the open project with the versions from their libraries" data-testid="update-project">
          Update project from library
        </button>
      </div>
      {lib?.error && (
        <div className="banner error" role="alert">
          {lib.error}
        </div>
      )}
      {readOnly && !lib?.error && lib && (
        <div className="banner" data-testid="read-only-banner">
          {libraryName(lib)} is read-only{lib.scope === 'builtin' ? ' (it is updated with each release)' : ''}. Use <b>Duplicate into</b> to change a copy in one of your libraries.
        </div>
      )}
      {conflict && (
        <div className="banner warning" role="alert" data-testid="conflict-banner">
          <span>
            {conflict.id} was changed on disk while your edit was being saved.
          </span>
          <button onClick={() => void resolveConflict(conflict.handle, conflict.kind, conflict.id, 'disk')}>Reload</button>
          <button onClick={() => void resolveConflict(conflict.handle, conflict.kind, conflict.id, 'mine')}>Keep mine</button>
        </div>
      )}
      <div className="library-body">
        <aside className="side-panel library-list">
          <div className="tabs" role="tablist">
            {TABS.map((t) => (
              <button
                key={t.kind}
                role="tab"
                aria-selected={kind === t.kind}
                className={kind === t.kind ? 'active' : ''}
                onClick={() => {
                  setKind(t.kind);
                  setSelectedId(null);
                }}
              >
                {t.label} ({Object.keys(items[t.kind]).length})
              </button>
            ))}
          </div>
          <input type="search" placeholder="Search…" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search library" />
          <div className="actions">
            <button onClick={create} disabled={readOnly} data-testid="lib-new">
              New
            </button>
            <button onClick={duplicate} disabled={!current || readOnly}>
              Duplicate
            </button>
            <button onClick={remove} disabled={!current || readOnly}>
              Delete
            </button>
          </div>
          {current && (
            <label className="field duplicate-into">
              <span>Duplicate into</span>
              <select value="" onChange={(e) => e.target.value && void duplicateInto(e.target.value)} disabled={!writable.length} data-testid="duplicate-into">
                <option value="">{writable.length ? 'Choose a library…' : 'No writable library'}</option>
                {writable.map((l) => (
                  <option key={l.handle} value={l.handle}>
                    {libraryName(l)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {sections.map((section) => (
            <section key={section.title ?? ''}>
              {section.title && <h3 className="list-group">{section.title}</h3>}
              <ul>
                {section.items.map((item) => {
                  const issues = issueCount(item.id);
                  const warning = issues > 0 && <span className="warning"> ⚠ {issues}</span>;
                  const symbol = kind === 'symbols' ? scope.symbols[item.id] : kind === 'parts' ? scope.symbols[items.parts[item.id]!.symbolId] : undefined;
                  return (
                    <li key={item.id}>
                      <button className={`part-item ${selectedId === item.id ? 'active' : ''}`} onClick={() => setSelectedId(item.id)} data-testid={`lib-item-${item.id}`}>
                        {symbol && <SymbolPreview symbol={symbol} size={30} />}
                        {kind !== 'parts' ? (
                          <span>
                            <strong>{item.name}</strong>
                            {warning}
                          </span>
                        ) : (
                          <span>
                            <strong>{item.name}</strong>
                            <small>
                              {item.id}
                              {issues > 0 && ' ·'}
                              {warning}
                            </small>
                          </span>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
          {broken.length > 0 && (
            <section>
              <h3 className="list-group">Could not be read</h3>
              <ul>
                {broken.map((e) => (
                  <li key={e.file}>
                    <button className={`part-item ${selectedId === e.id ? 'active' : ''}`} onClick={() => setSelectedId(e.id)} title={e.message} data-testid={`lib-broken-${e.id}`}>
                      <span>
                        <strong>{e.id}</strong>
                        <small className="warning">⚠ {e.message}</small>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </aside>
        <main className="library-editor">
          {!current && !brokenSelected && <p className="empty-hint">Select an item on the left{readOnly ? '' : ', or create a new one'}.</p>}
          {brokenSelected && (
            <div className="empty-hint">
              <p>
                <b>{brokenSelected.file}</b> could not be read: {brokenSelected.message}
              </p>
              <p>Fix the file (it is reloaded automatically, or press F5), or delete it in the library folder.</p>
            </div>
          )}
          {current && (
            <fieldset className="item-id-row" disabled={readOnly}>
              <TextField label="ID (file name)" value={selectedId!} testId="item-id" onCommit={(v) => rename(v.trim())} />
            </fieldset>
          )}
          {current && (
            <fieldset className="editor-fieldset" disabled={readOnly} data-readonly={readOnly}>
              {kind === 'symbols' && <SymbolEditor key={`${activeHandle}/${selectedId}`} symbol={items.symbols[selectedId!]!} />}
              {kind === 'footprints' && lib && <FootprintEditor key={`${activeHandle}/${selectedId}`} footprint={items.footprints[selectedId!]!} library={lib} />}
              {kind === 'parts' && <PartEditor key={`${activeHandle}/${selectedId}`} part={items.parts[selectedId!]!} scope={scope} ownItems={items} libraryName={named?.name ?? ''} />}
            </fieldset>
          )}
        </main>
      </div>
      {manager && <LibraryManager onClose={() => setManager(false)} />}
    </div>
  );
}
