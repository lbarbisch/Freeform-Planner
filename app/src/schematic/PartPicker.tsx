import { useMemo, useState } from 'react';
import { groupParts, type PartDef } from '../core';
import { usableLibraries, useApp } from '../app/store';
import { SymbolPreview } from './SymbolGraphics';

/** Parts of all loaded libraries, by library and then by group. */
export function PartPicker({ active, onPick }: { active: string | null; onPick: (partId: string) => void }) {
  const library = useApp((s) => s.library);
  const libraries = useApp((s) => s.libraries);
  const [query, setQuery] = useState('');
  const sections = useMemo(() => {
    const q = query.trim().toLowerCase();
    const parts = Object.values(library.parts).filter((p) => !q || `${p.id} ${p.name} ${p.description} ${p.group ?? ''} ${p.origin?.libraryName ?? ''}`.toLowerCase().includes(q));
    const byLibrary = new Map<string, PartDef[]>();
    for (const p of parts) byLibrary.set(p.origin?.library ?? '', [...(byLibrary.get(p.origin?.library ?? '') ?? []), p]);
    // libraries in their configured order: built-in first, then the global list, then project libraries
    return usableLibraries(libraries)
      .map((u) => ({ name: u.named.name, uuid: u.named.uuid, groups: groupParts(library, byLibrary.get(u.named.uuid) ?? []) }))
      .filter((s) => s.groups.length);
  }, [library, libraries, query]);
  const showLibraries = sections.length > 1;

  return (
    <aside className="side-panel part-picker" aria-label="Part library">
      <input type="search" placeholder="Search parts…" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search parts" />
      {sections.map((s) => (
        <div key={s.uuid} className="picker-library" data-testid={`picker-library-${s.name}`}>
          {showLibraries && <h2 className="picker-library-name">{s.name}</h2>}
          {s.groups.map((g) => (
            <section key={g.group}>
              <h3>{g.group}</h3>
              <ul>
                {g.parts.map((p) => {
                  const symbol = library.symbols[p.symbolId];
                  return (
                    <li key={p.id}>
                      <button className={`part-item ${active === p.id ? 'active' : ''}`} onClick={() => onPick(p.id)} title={p.description} data-testid={`part-${p.id}`}>
                        {symbol && <SymbolPreview symbol={symbol} size={34} />}
                        <span>
                          <strong>{p.name}</strong>
                          <small>{p.description || `${p.variants.length} footprint${p.variants.length === 1 ? '' : 's'}`}</small>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      ))}
      {!sections.length && <p className="muted">{query ? 'No parts match.' : 'No parts: the libraries are empty or not loaded.'}</p>}
    </aside>
  );
}
