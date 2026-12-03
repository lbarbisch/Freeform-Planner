/** app://bundle/… serves the renderer, lib://<library>/models/… serves model files of loaded
 * libraries. Nothing else is reachable from the renderer. */
import { protocol } from 'electron';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { isInside } from './appPaths';
import { modelFile } from './libraryFs';

export const APP_ORIGIN = 'app://bundle';

/** No remote content at all; styles inline because React sets style attributes. */
export const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: lib:",
  "connect-src 'self' lib: data: blob:",
  "worker-src 'self' blob:",
  "font-src 'self' data:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
  '.obj': 'text/plain; charset=utf-8',
  '.mtl': 'text/plain; charset=utf-8',
};

/** Must run before app.whenReady(). */
export function registerSchemes(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
    { scheme: 'lib', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
  ]);
}

const notFound = () => new Response('Not found', { status: 404 });

export function handleProtocols(rendererDir: string, libraryRoot: (handleOrUuid: string) => string | null): void {
  protocol.handle('app', async (req) => {
    const url = new URL(req.url);
    if (url.host !== 'bundle') return notFound();
    const rel = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
    const file = resolve(rendererDir, `.${rel}`);
    if (!isInside(rendererDir, file)) return notFound();
    try {
      const body = await readFile(file);
      return new Response(body, {
        headers: { 'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream', 'content-security-policy': CSP },
      });
    } catch {
      return notFound();
    }
  });

  protocol.handle('lib', async (req) => {
    const url = new URL(req.url);
    const root = libraryRoot(url.host);
    const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const ext = extname(rel).toLowerCase();
    if (!root || (ext !== '.obj' && ext !== '.mtl')) return notFound();
    const file = modelFile(root, rel.slice(0, -ext.length), ext.slice(1) as 'obj' | 'mtl');
    if (!file) return notFound();
    try {
      return new Response(await readFile(file), { headers: { 'content-type': MIME[ext]!, 'access-control-allow-origin': '*', 'cache-control': 'no-cache' } });
    } catch {
      return notFound();
    }
  });
}
