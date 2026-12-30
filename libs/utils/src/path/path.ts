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
  return segmentsBelow(root, path).some((segment) => segment.startsWith('.'));
}

/** `..data` and `..2026_12_30_18_25_00.123456789` */
const VOLUME_FOLDER = /^\.\.(?:data$|\d{4}_\d{2}_\d{2})/;

/**
 * Whether the real path that a link in the folder `root` leads to is hidden. The files of a mounted Kubernetes volume
 * are links into its folder `..data`, which leads to one named after the time, so these two do not count.
 */
export function isHiddenTarget(realRoot: string, realPath: string): boolean {
  return segmentsBelow(realRoot, realPath).some((segment) => segment.startsWith('.') && !VOLUME_FOLDER.test(segment));
}

/** The segments of `path` below the folders it shares with `root`. */
function segmentsBelow(root: string, path: string): string[] {
  const rootSegments = root.split(/[\\/]/);
  const segments = path.split(/[\\/]/);
  const shared = segments.findIndex((segment, position) => segment !== rootSegments[position]);
  return shared === -1 ? [] : segments.slice(shared);
}
