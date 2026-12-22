import type { ServerResponse } from 'node:http';
import path from 'node:path';
import { UI_MOUNT_PATH } from '@disco/core/utils/url';
import type { RequestHandler, Response } from 'express';

const ONE_YEAR_SECONDS = 31_536_000;
const HASHED_ASSET_RE = /[-.][a-zA-Z0-9_-]{8,}\./;
const PRECOMPRESSED_SUFFIX_RE = /\.(?:gz|br)$/i;

function stripPrecompressedSuffix(filePath: string): string {
  return filePath.replace(PRECOMPRESSED_SUFFIX_RE, '');
}

function isHashedAsset(filePath: string): boolean {
  const logicalPath = stripPrecompressedSuffix(filePath);
  const normalized = logicalPath.split(path.sep).join('/');
  const basename = path.basename(logicalPath);
  return normalized.includes('/assets/') && HASHED_ASSET_RE.test(basename);
}

export function setBundledUiStaticHeaders(res: ServerResponse, filePath: string): void {
  // Only the fixed, bundled scene interpreter runs WASM, never the app document.
  if (/^widget-scene-[\w-]+\.js$/u.test(path.basename(stripPrecompressedSuffix(filePath)))) {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'wasm-unsafe-eval'; connect-src 'none'"
    );
  }
  if (isHashedAsset(filePath)) {
    res.setHeader('Cache-Control', `public, max-age=${ONE_YEAR_SECONDS}, immutable`);
    return;
  }

  if (path.basename(stripPrecompressedSuffix(filePath)) === 'index.html') {
    res.setHeader('Cache-Control', 'no-cache');
  }
}

export function setBundledUiFallbackHeaders(res: Response): void {
  res.setHeader('Cache-Control', 'no-cache');
}

/** Keep shared voice links on the bundled UI without intercepting its API. */
export const redirectBundledVoiceUi: RequestHandler = (req, res, next) => {
  if (
    !['GET', 'HEAD'].includes(req.method) ||
    !/^\/voice(?:\/|$)/i.test(req.path) ||
    /^\/voice\/api(?:\/|$)/i.test(req.path)
  ) {
    next();
    return;
  }
  const queryAt = req.originalUrl.indexOf('?');
  const query = queryAt < 0 ? '' : req.originalUrl.slice(queryAt);
  setBundledUiFallbackHeaders(res);
  res.redirect(302, `${UI_MOUNT_PATH}/voice${query}`);
};

const ROOT_MOUNTED_UI_PREFIXES = new Set([
  'a',
  'b',
  'demo',
  'm',
  'marketplace',
  's',
  'settings',
  'w',
]);

/**
 * Whether a root-mounted GET should receive the SPA shell.
 *
 * The installed UI is also available under /ui, but public reverse proxies
 * commonly expose it at the origin root. Keep this allowlisted so API paths
 * such as /sessions, /tasks, /socket.io, and /health still reach Feathers.
 */
export function isBundledUiDeepLink(pathname: string): boolean {
  const normalized = pathname.replace(/^\/+|\/+$/g, '');
  if (!normalized) return false;
  if (normalized === 'knowledge') return true;
  const [prefix] = normalized.split('/');
  return ROOT_MOUNTED_UI_PREFIXES.has(prefix);
}
