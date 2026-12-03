/** The desktop shell (Electron main process), reached through the API the preload script
 * exposes. Replaces the browser storage and file pickers of the web version. */
import type { FfpApi } from '../../electron/ipc';

export type * from '../../electron/ipc';

declare global {
  interface Window {
    ffp?: FfpApi;
  }
}

function missing(): never {
  throw new Error('Freeform-Planner runs in its desktop shell only (window.ffp is missing).');
}

export const host: FfpApi = typeof window !== 'undefined' && window.ffp ? window.ffp : (new Proxy({}, { get: missing }) as FfpApi);

/** Message of an error thrown in the main process ("Error invoking remote method 'x': Error: msg" -> "msg"). */
export function errorMessage(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, '');
}
