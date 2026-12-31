import type { CompiledWidget, CompiledWidgetLookup, FileSource, FileSourceBuild } from '@frontmcp/uipack';

import { readSkillFilesWith, type SkillFileReader, type SkillFileStats } from '../skill/skill-files';

/** A skill file's bytes, as text where they are valid UTF-8, and its modification time. */
export type BundledSkillFile = ({ text: string } | { base64: string }) & { modifiedAt: number };

/** The files a server names, in the bundle of a runtime without a file system. Every path starts with `root`. */
export interface BundledFiles {
  /** The folder that stands for the project's, `/` or below it. */
  root: string;
  /** By {@link bundledWidgetKey}. */
  widgets: Record<string, CompiledWidget>;
  skillFiles: Record<string, BundledSkillFile>;
  /** Links on the way to those files, each with the path it leads to. */
  skillLinks: Record<string, string>;
}

/** `path` without `.` and `..`, below `root` when it is relative. */
export function bundledPath(root: string, path: string): string {
  const segments: string[] = [];
  for (const segment of (path.startsWith('/') ? path : `${root}/${path}`).split('/')) {
    if (segment === '..') segments.pop();
    else if (segment !== '' && segment !== '.') segments.push(segment);
  }
  return `/${segments.join('/')}`;
}

/** The one key of a widget's or page's build, for the build that compiles it and the runtime that looks it up. */
export function bundledWidgetKey(root: string, source: FileSource, build: FileSourceBuild): string {
  const { inlineReact, hydrate, transformOnly, bundleOptions } = build;
  const exportName = source.exportName ?? 'default';
  const path = bundledPath(root, source.file);
  return JSON.stringify([path, exportName, inlineReact, hydrate, transformOnly, bundleOptions]);
}

function widgetLookup({ root, widgets }: BundledFiles): CompiledWidgetLookup {
  const compiled = new Map(Object.entries(widgets));
  return (source, build) => {
    const widget = compiled.get(bundledWidgetKey(root, source, build));
    if (widget) return widget;
    throw new Error(
      `The FileSource "${source.file}" is not in this bundle. \`frontmcp build\` compiles the widgets and the ` +
        '`auth.ui` pages the server names while it builds, and its output names each one it left out and why.',
    );
  };
}

/** An error of a file function, with Node's code and without a path where Node names none. */
function fileError(code: 'ENOENT' | 'ENOTDIR' | 'EISDIR', reason: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: ${reason}`), { code });
}

function bytesOf(file: BundledSkillFile): Buffer {
  return 'text' in file ? Buffer.from(file.text, 'utf-8') : Buffer.from(file.base64, 'base64');
}

function sizeOf(file: BundledSkillFile): number {
  return 'text' in file ? Buffer.byteLength(file.text, 'utf-8') : Buffer.byteLength(file.base64, 'base64');
}

type EntryKind = 'file' | 'folder' | 'link';

function statsOf(kind: EntryKind, size: number, modifiedAt: number): SkillFileStats {
  return {
    size,
    mtime: new Date(Math.round(modifiedAt)),
    mtimeMs: modifiedAt,
    isFile: () => kind === 'file',
    isDirectory: () => kind === 'folder',
    isSymbolicLink: () => kind === 'link',
  };
}

/** Answers for the bundled files as Node answers for the same files on a disk. */
class BundledSkillFileReader implements SkillFileReader {
  readonly projectDir: string;
  private readonly files: ReadonlyMap<string, BundledSkillFile>;
  private readonly sizes = new Map<string, number>();
  private readonly links: ReadonlyMap<string, string>;
  private readonly folders = new Map<string, Set<string>>();

  constructor(bundle: BundledFiles) {
    this.projectDir = bundledPath('/', bundle.root);
    this.files = new Map(Object.entries(bundle.skillFiles));
    for (const [path, file] of this.files) this.sizes.set(path, sizeOf(file));
    this.links = new Map(Object.entries(bundle.skillLinks));
    for (const path of [...this.files.keys(), ...this.links.keys()]) this.addToFolders(path);
  }

  private addToFolders(path: string): void {
    const start = this.projectDir === '/' ? '/' : `${this.projectDir}/`;
    if (path === start || !path.startsWith(start) || bundledPath('/', path) !== path) {
      throw new Error(
        `The bundled skill file "${path}" is not a path below the root of its bundle, "${this.projectDir}"`,
      );
    }
    for (let child = path; child !== this.projectDir;) {
      const slash = child.lastIndexOf('/');
      const folder = child.slice(0, slash) || '/';
      const names = this.folders.get(folder) ?? new Set<string>();
      names.add(child.slice(slash + 1));
      this.folders.set(folder, names);
      child = folder;
    }
  }

  /** `path` with each link in it followed; `lastLink: 'kept'` leaves a link that the whole path names. */
  private resolve(path: string, lastLink: 'followed' | 'kept' = 'followed'): string {
    const segments = bundledPath(this.projectDir, path).split('/').slice(1);
    return segments.reduce((parent, name, index) => {
      const child = `${parent}/${name}`;
      const isKept = lastLink === 'kept' && index === segments.length - 1;
      return (isKept ? undefined : this.links.get(child)) ?? child;
    }, '');
  }

  async realpath(path: string): Promise<string> {
    const real = this.resolve(path);
    if (this.files.has(real) || this.folders.has(real)) return real;
    throw fileError(
      'ENOENT',
      `no such file in this bundle, "${path}"; the output of \`frontmcp build\` names the skill files it bundled and left out`,
    );
  }

  async stat(path: string): Promise<SkillFileStats> {
    const real = await this.realpath(path);
    const file = this.files.get(real);
    return file ? statsOf('file', this.sizes.get(real) ?? 0, file.modifiedAt) : statsOf('folder', 0, 0);
  }

  async lstat(path: string): Promise<SkillFileStats> {
    return this.links.has(this.resolve(path, 'kept')) ? statsOf('link', 0, 0) : this.stat(path);
  }

  async fileExists(path: string): Promise<boolean> {
    return this.realpath(path).then(
      () => true,
      () => false,
    );
  }

  async readdir(path: string): Promise<string[]> {
    const names = this.folders.get(await this.realpath(path));
    if (!names) throw fileError('ENOTDIR', `not a folder, "${path}"`);
    return [...names];
  }

  async readFileBuffer(path: string): Promise<Buffer> {
    const file = this.files.get(await this.realpath(path));
    if (!file) throw fileError('EISDIR', 'illegal operation on a directory, read');
    return bytesOf(file);
  }

  async readFile(path: string): Promise<string> {
    return (await this.readFileBuffer(path)).toString('utf-8');
  }
}

const COMPILED_WIDGETS = Symbol.for('frontmcp.compiledWidgets');

/** Called by the module that `frontmcp build --target cloudflare` writes, before the server is imported. */
export function registerBundledFiles(bundle: BundledFiles): void {
  readSkillFilesWith(new BundledSkillFileReader(bundle));
  Object.assign(globalThis, { [COMPILED_WIDGETS]: widgetLookup(bundle) });
}
