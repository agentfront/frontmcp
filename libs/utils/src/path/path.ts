/**
 * Path utilities for URL and file path manipulation.
 *
 * Provides common operations for normalizing and joining path segments.
 */

import { trimBoth } from '../regex';

/**
 * Trim leading and trailing slashes from a string.
 *
 * Uses a safe non-regex approach to avoid ReDoS vulnerabilities
 * (the pattern /^\/+|\/+$/g can cause polynomial backtracking).
 *
 * @param s - The string to trim (null/undefined treated as empty string)
 * @returns String with leading/trailing slashes removed
 *
 * @example
 * trimSlashes('/path/to/resource/') // 'path/to/resource'
 * trimSlashes('no-slashes') // 'no-slashes'
 * trimSlashes('///multiple///') // 'multiple'
 */
export function trimSlashes(s: string | null | undefined): string {
  return trimBoth(s ?? '', '/');
}

/**
 * Join URL path segments with a single slash and no trailing slash.
 * Empty segments are filtered out.
 *
 * @param parts - Path segments to join
 * @returns Joined path starting with / or empty string
 *
 * @example
 * joinPath('api', 'v1', 'users') // '/api/v1/users'
 * joinPath('/api/', '/v1/', '/users/') // '/api/v1/users'
 * joinPath('', 'path', '') // '/path'
 * joinPath() // ''
 */
export function joinPath(...parts: string[]): string {
  const cleaned = parts.map((p) => trimSlashes(p)).filter(Boolean);
  return cleaned.length ? `/${cleaned.join('/')}` : '';
}

/**
 * Whether `path` is hidden as seen from the folder `root`: a segment below the folders both share begins with a dot.
 * Folders above `root` do not count, so a file in `~/.config/app` is not hidden from `~/.config/app` itself.
 */
export function isHiddenBelow(root: string, path: string): boolean {
  const rootSegments = root.split(/[\\/]/);
  const segments = path.split(/[\\/]/);
  const shared = segments.findIndex((segment, position) => segment !== rootSegments[position]);
  return shared !== -1 && segments.slice(shared).some((segment) => segment.startsWith('.'));
}
