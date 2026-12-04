function notAvailable(name: string): never {
  throw new Error(`path.${name}() is not available in browser environments`);
}

export function resolve(..._segments: string[]): string {
  return notAvailable('resolve');
}

export function join(..._segments: string[]): string {
  return notAvailable('join');
}

export function basename(p: string, ext?: string): string {
  // Strip trailing separators to match Node behavior (e.g. "foo/bar/" → "bar")
  let end = p.length;
  while (end > 0 && (p[end - 1] === '/' || p[end - 1] === '\\')) end--;
  const trimmed = p.slice(0, end);
  const lastSep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  let base = lastSep >= 0 ? trimmed.slice(lastSep + 1) : trimmed;
  if (ext && base.endsWith(ext)) {
    base = base.slice(0, -ext.length);
  }
  return base;
}

export function dirname(_p: string): string {
  return notAvailable('dirname');
}

export function extname(p: string): string {
  const base = basename(p);
  const dotIndex = base.lastIndexOf('.');
  return dotIndex > 0 ? base.slice(dotIndex) : '';
}

export function isAbsolute(p: string): boolean {
  // Mirrors Node's `path.isAbsolute`: POSIX root, Windows drive-letter
  // (`C:\foo` / `C:/foo`), and UNC (`\\server\share`).
  if (!p) return false;
  if (p.startsWith('/') || p.startsWith('\\')) return true;
  if (/^[A-Za-z]:[\\/]/.test(p)) return true;
  return false;
}

export function pathToFileURL(_p: string): URL {
  return notAvailable('pathToFileURL');
}

/**
 * Platform-specific path separator. In browser/Worker builds we mirror POSIX
 * (`/`) — these targets never read a real filesystem so the value is only
 * used for string parsing, and POSIX matches the runtime's URL conventions.
 */
export const sep = '/';
