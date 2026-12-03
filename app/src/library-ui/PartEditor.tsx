import { useMemo } from 'react';
import { autoPinMap, naturalCompare, partGroup, splitRef, upsert, validatePart, type LibrarySet, type PartDef, type PartVariant } from '../core';
import { applyLibrary } from '../app/store';
import { Issues, TextField } from '../app/fields';
import { SymbolPreview } from '../schematic/SymbolGraphics';

/** Keys a part can use: own items first (plain IDs), then other libraries' items (name:ID). */
function refKeys(all: Record<string, unknown>, ownName: string): string[] {
  const keys = Object.keys(all).filter((k) => splitRef(k).library !== ownName);
  const own = keys.filter((k) => splitRef(k).library === null).sort(naturalCompare);
  return [...own, ...keys.filter((k) => splitRef(k).library !== null).sort(naturalCompare)];
}

/** `library` is everything the part can reference: its own library's items by ID and other
 * libraries' items as name:ID (see scopeFor). */
export function PartEditor({ part, scope: library, ownItems, libraryName }: { part: PartDef; scope: LibrarySet; ownItems: LibrarySet; libraryName: string }) {
  const issues = useMemo(() => validatePart(library, part), [library, part]);
  const symbol = library.symbols[part.symbolId];
  const footprintIds = useMemo(() => refKeys(library.footprints, libraryName), [library.footprints, libraryName]);
  const symbolIds = useMemo(() => refKeys(library.symbols, libraryName), [library.symbols, libraryName]);
  const label = (key: string, name: string) => {
    const lib = splitRef(key).library;
    return lib ? `${name} (${lib})` : name;
  };
  const groups = useMemo(() => [...new Set(['Passives', 'Diodes', 'Transistors', 'Analog', 'Logic', 'Connectors', 'Power', ...Object.values(ownItems.parts).map((p) => partGroup(library, p))])].sort(naturalCompare), [library, ownItems]);

  const update = (patch: Partial<PartDef>) => applyLibrary((l) => upsert(l, 'parts', { ...part, ...patch }));
  const setVariant = (i: number, v: PartVariant) => update({ variants: part.variants.map((x, j) => (j === i ? v : x)) });
  const moveVariant = (i: number, d: -1 | 1) => {
    const variants = [...part.variants];
    const [v] = variants.splice(i, 1);
    variants.splice(i + d, 0, v!);
    update({ variants });
  };

  return (
    <div className="part-editor" data-testid="part-editor">
      <section className="form-grid">
        <TextField label="Name" value={part.name} onCommit={(name) => update({ name })} testId="part-name" />
        <TextField label="Default value" value={part.defaultValue} onCommit={(defaultValue) => update({ defaultValue })} testId="part-value" />
        <TextField label="Description" value={part.description} onCommit={(description) => update({ description })} />
        <TextField
          label="Group"
          value={part.group ?? ''}
          placeholder={partGroup(library, { ...part, group: '' })}
          suggestions={groups}
          testId="part-group"
          onCommit={(g) => update({ group: g.trim() || undefined })}
        />
        <label className="field">
          <span>Symbol</span>
          <select value={part.symbolId} onChange={(e) => update({ symbolId: e.target.value })} data-testid="part-symbol">
            {!symbol && <option value={part.symbolId}>(missing) {part.symbolId}</option>}
            {symbolIds.map((id) => (
              <option key={id} value={id}>
                {label(id, library.symbols[id]!.name)}
              </option>
            ))}
          </select>
        </label>
        {symbol && <SymbolPreview symbol={symbol} size={96} />}
      </section>

      <h3>Footprint variants</h3>
      <p className="muted">The first variant is used when the part is placed; F cycles through them in the 3D layout.</p>
      {part.variants.map((v, i) => {
        const fp = library.footprints[v.footprintId];
        return (
          <section key={i} className="variant" data-testid={`variant-${i}`}>
            <header>
              <strong>{i + 1}.</strong>
              <select
                value={v.footprintId}
                onChange={(e) => {
                  const next = library.footprints[e.target.value];
                  setVariant(i, { footprintId: e.target.value, pinMap: symbol && next ? autoPinMap(symbol, next) : {} });
                }}
                aria-label="Footprint"
              >
                {!fp && <option value={v.footprintId}>(missing) {v.footprintId}</option>}
                {footprintIds.map((id) => (
                  <option key={id} value={id}>
                    {label(id, library.footprints[id]!.name)}
                  </option>
                ))}
              </select>
              <button onClick={() => symbol && fp && setVariant(i, { ...v, pinMap: autoPinMap(symbol, fp) })} disabled={!symbol || !fp}>
                Map by number
              </button>
              <button className="icon" onClick={() => moveVariant(i, -1)} disabled={i === 0} aria-label="Move up">
                ↑
              </button>
              <button className="icon" onClick={() => moveVariant(i, 1)} disabled={i === part.variants.length - 1} aria-label="Move down">
                ↓
              </button>
              <button className="icon" onClick={() => update({ variants: part.variants.filter((_, j) => j !== i) })} aria-label="Remove variant">
                ×
              </button>
            </header>
            {symbol && fp && (
              <table className="mini">
                <thead>
                  <tr>
                    <th>Symbol pin</th>
                    <th>Footprint pin</th>
                  </tr>
                </thead>
                <tbody>
                  {symbol.pins.map((sp) => (
                    <tr key={sp.number}>
                      <td>
                        {sp.number} {sp.name && <span className="muted">({sp.name})</span>}
                      </td>
                      <td>
                        <select
                          value={v.pinMap[sp.number] ?? ''}
                          onChange={(e) => {
                            const pinMap = { ...v.pinMap };
                            if (e.target.value) pinMap[sp.number] = e.target.value;
                            else delete pinMap[sp.number];
                            setVariant(i, { ...v, pinMap });
                          }}
                          aria-label={`Footprint pin for symbol pin ${sp.number}`}
                        >
                          <option value="">–</option>
                          {fp.pins.map((p) => (
                            <option key={p.number} value={p.number}>
                              {p.number}
                            </option>
                          ))}
                        </select>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        );
      })}
      <button
        onClick={() => {
          const fpId = footprintIds.find((id) => !library.footprints[id]!.isWire) ?? footprintIds[0];
          const fp = fpId ? library.footprints[fpId] : undefined;
          if (fpId) update({ variants: [...part.variants, { footprintId: fpId, pinMap: symbol && fp ? autoPinMap(symbol, fp) : {} }] });
        }}
        data-testid="add-variant"
      >
        Add footprint variant
      </button>
      <h3>Check</h3>
      <Issues issues={issues} />
    </div>
  );
}
