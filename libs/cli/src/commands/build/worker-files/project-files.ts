import * as path from 'path';

import { fileExists, lstat, readdir, readFileBuffer, readJSON, realpath, stat } from '@frontmcp/utils';

/** The folder that stands for the project's in the bundle, so no path of the build machine is in it. */
export const BUNDLED_PROJECT_ROOT = '/frontmcp-project';

/** How the name of the folder starts that the build starts the server from. */
export const BOOT_FOLDER_PREFIX = '.frontmcp-extract-';

/** A bundled skill file, as `registerBundledFiles()` of `@frontmcp/sdk` takes it. */
export type BundledSkillFile = ({ text: string } | { base64: string }) & { modifiedAt: number };

export interface LeftOutFile {
  /** The path as the server names it, below {@link BUNDLED_PROJECT_ROOT} where it is in the project. */
  path: string;
  reason: string;
  /** The tool or skill it was asked for; unset for a skill folder that a module reads while it loads. */
  askedBy?: string;
}

type Dependencies = Record<string, string>;

interface PackageManifest {
  dependencies?: Dependencies;
  devDependencies?: Dependencies;
  peerDependencies?: Dependencies;
  optionalDependencies?: Dependencies;
}

const SECRET_NAMES = [
  /^\.(git|ssh|aws|azure|gnupg|kube|docker)$/i,
  /^\.env(rc)?$|^\.env\.(?!(example|sample|template)$)/i,
  /^\.dev\.vars(\..*)?$/i,
  /^\.(npmrc|yarnrc|netrc|pypirc|pgpass|htpasswd|git-credentials)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)$/i,
  /^(credentials|secrets?|service[-_]?account)(\.(json|ya?ml|toml|ini))?$/i,
  /.\.(env|pem|key|p12|pfx|p8|jks|keystore|kdbx|ppk|tfstate|tfstate\.backup)$/i,
];

/** Whether a path names a credential file, or leads through a folder named like one. */
export function isNamedLikeSecret(names: readonly string[]): boolean {
  return names.some((name) => SECRET_NAMES.some((pattern) => pattern.test(name)));
}

/** The folders and name that lead from `folder` to `file`; undefined for a file outside it. */
function namesBelow(folder: string, file: string): string[] | undefined {
  const relative = path.relative(folder, file);
  const names = relative.split(path.sep);
  return names[0] === '..' || path.isAbsolute(relative) ? undefined : names;
}

interface PackageFile {
  packageName: string;
  /** The folders and name that lead to the file from the package's folder. */
  names: string[];
}

/** The package a file in a `node_modules` folder is in. */
function installedPackageFile(file: string): PackageFile | undefined {
  const names = path.normalize(file).split(path.sep);
  const start = names.lastIndexOf('node_modules') + 1;
  if (start === 0) return undefined;
  const end = start + (names[start]?.startsWith('@') ? 2 : 1);
  return { packageName: names.slice(start, end).join('/'), names: names.slice(end) };
}

/** For whoever reads a left-out file, it is not there. */
export class LeftOutError extends Error {
  readonly code = 'ENOENT';
}

/** Reads the project's files for the server that boots in the build, and keeps each skill file it hands out. */
export class ProjectFiles {
  readonly projectDir = BUNDLED_PROJECT_ROOT;
  readonly skillFiles: Record<string, BundledSkillFile> = {};
  readonly skillLinks: Record<string, string> = {};
  readonly leftOut = new Map<string, LeftOutFile>();
  /** The tool or skill the files are read for. */
  askedBy?: string;

  private namedPackages?: Promise<Map<string, string>>;

  private constructor(private readonly realProjectDir: string) {}

  static async of(projectDir: string): Promise<ProjectFiles> {
    return new ProjectFiles(await realpath(projectDir));
  }

  leaveOut(file: string, reason: string): LeftOutError {
    const known = this.leftOut.get(file);
    this.leftOut.set(file, { path: file, reason: known?.reason ?? reason, askedBy: known?.askedBy ?? this.askedBy });
    return new LeftOutError(`${file} ${reason}`);
  }

  private onDisk(bundledPath: string): string {
    return path.join(this.realProjectDir, bundledPath.slice(BUNDLED_PROJECT_ROOT.length));
  }

  /** The folders of the packages the project's `package.json` names, and of `@frontmcp/ui`, which mounts every widget. */
  private async findNamedPackages(): Promise<Map<string, string>> {
    const manifest = await readJSON<PackageManifest>(path.join(this.realProjectDir, 'package.json'));
    const { dependencies, devDependencies, peerDependencies, optionalDependencies } = manifest ?? {};
    const named = { ...dependencies, ...devDependencies, ...peerDependencies, ...optionalDependencies };
    const folders = new Map<string, string>();
    for (const name of new Set(['@frontmcp/ui', ...Object.keys(named)])) {
      const folder = await this.folderOfPackage(name);
      if (folder && !namesBelow(folder, this.realProjectDir)) folders.set(name, folder);
    }
    return folders;
  }

  private async folderOfPackage(name: string): Promise<string | undefined> {
    for (let folder = this.realProjectDir; ; folder = path.dirname(folder)) {
      const installed = path.join(folder, 'node_modules', name);
      if (await fileExists(installed)) return realpath(installed);
      if (folder === path.dirname(folder)) return undefined;
    }
  }

  /** The package a file on this machine is in: an installed one, or one linked from the project's workspace. */
  private async packageFileOf(file: string): Promise<PackageFile | undefined> {
    const installed = installedPackageFile(file);
    if (installed) return installed;
    this.namedPackages ??= this.findNamedPackages();
    for (const [packageName, folder] of await this.namedPackages) {
      const names = namesBelow(folder, file);
      if (names) return { packageName, names };
    }
    return undefined;
  }

  /** Leaves out `file` when it is in a package. */
  async leaveOutOfPackage(file: string): Promise<LeftOutError | undefined> {
    const packageFile = path.isAbsolute(file) ? await this.packageFileOf(file) : undefined;
    if (!packageFile) return undefined;
    const { packageName, names } = packageFile;
    return this.leaveOut(
      [packageName, ...names].join('/'),
      `is a file of the package "${packageName}", and the build bundles the files of the project itself: copy it there ` +
        "and name it in the project's own code",
    );
  }

  /** Why a file on this machine that a widget is built from may not be bundled; undefined for one that may. */
  async refusalOf(diskPath: string): Promise<string | undefined> {
    const real = await realpath(diskPath);
    const names = (await this.packageFileOf(real))?.names ?? namesBelow(this.realProjectDir, real);
    const shown = path.relative(this.realProjectDir, real).split(path.sep).join('/');
    if (!names) return `${shown}, which is outside the project folder and in no package that its package.json names`;
    return isNamedLikeSecret(names) ? `${shown}, which is named like a secret` : undefined;
  }

  /** Leaves out a path that does not start with the bundled root, as every path does that the build can follow. */
  private async outside(file: string): Promise<LeftOutError> {
    const ofPackage = await this.leaveOutOfPackage(file);
    if (ofPackage) return ofPackage;
    const names = path.isAbsolute(file) ? namesBelow(this.realProjectDir, file) : undefined;
    if (!names) return this.leaveOut(file, 'is outside the project folder');
    if (names[0].startsWith(BOOT_FOLDER_PREFIX)) names.shift();
    return this.leaveOut(
      names.join('/'),
      'does not start from the module that names it, as it must in a Worker: it is made with process.cwd(), or declared ' +
        'with skill(), @Skill(), skillDir(), @App() or @FrontMcp() under another name. Write it with ' +
        'new URL(..., import.meta.url), or call the declaration by the name @frontmcp/sdk exports it under',
    );
  }

  /** Where `file` leads with the links in it followed, below the bundled root; throws for a file that is left out. */
  private async resolve(file: string, lastLink: 'followed' | 'kept' = 'followed'): Promise<string> {
    const asked = bundledPathOf(file);
    if (asked !== BUNDLED_PROJECT_ROOT && !asked.startsWith(`${BUNDLED_PROJECT_ROOT}/`)) throw await this.outside(file);
    const names = asked.slice(BUNDLED_PROJECT_ROOT.length).split('/').filter(Boolean);
    if (isNamedLikeSecret(names)) throw this.leaveOut(asked, 'is named like a secret');
    let real = BUNDLED_PROJECT_ROOT;
    for (const [index, name] of names.entries()) {
      const child = `${real}/${name}`;
      const isLink = (await lstat(this.onDisk(child))).isSymbolicLink();
      if (!isLink || (lastLink === 'kept' && index === names.length - 1)) {
        real = child;
        continue;
      }
      const target = namesBelow(this.realProjectDir, await realpath(this.onDisk(child)));
      if (!target) throw this.leaveOut(asked, 'is behind a link that leaves the project folder');
      if (isNamedLikeSecret(target)) {
        throw this.leaveOut(asked, 'is behind a link to a file or folder named like a secret');
      }
      real = path.posix.join(BUNDLED_PROJECT_ROOT, ...target);
      this.skillLinks[child] = real;
    }
    return real;
  }

  async realpath(file: string): Promise<string> {
    return this.resolve(file);
  }

  /** The path on this machine of a file that may be bundled. */
  async diskPathOf(file: string): Promise<string> {
    return this.onDisk(await this.resolve(file));
  }

  async stat(file: string) {
    return stat(await this.diskPathOf(file));
  }

  async lstat(file: string) {
    return lstat(this.onDisk(await this.resolve(file, 'kept')));
  }

  async fileExists(file: string): Promise<boolean> {
    return this.stat(file).then(
      () => true,
      () => false,
    );
  }

  /** The names in a folder, without those of files that are left out. */
  async readdir(folder: string): Promise<string[]> {
    const real = await this.resolve(folder);
    const names: string[] = [];
    for (const name of await readdir(this.onDisk(real))) {
      const isLeftOut = await this.resolve(`${real}/${name}`).then(
        () => false,
        (error: unknown) => error instanceof LeftOutError,
      );
      if (!isLeftOut) names.push(name);
    }
    return names;
  }

  async readFileBuffer(file: string): Promise<Buffer> {
    const real = await this.resolve(file);
    const bytes = await readFileBuffer(this.onDisk(real));
    const { mtimeMs: modifiedAt } = await stat(this.onDisk(real));
    const text = bytes.toString('utf-8');
    this.skillFiles[real] = Buffer.from(text, 'utf-8').equals(bytes)
      ? { text, modifiedAt }
      : { base64: bytes.toString('base64'), modifiedAt };
    return bytes;
  }

  async readFile(file: string): Promise<string> {
    return (await this.readFileBuffer(file)).toString('utf-8');
  }
}

/** The path of a file the server names, from the bundled root when it is relative. */
export function bundledPathOf(file: string, isWindows = path.sep === '\\'): string {
  return path.posix.resolve(BUNDLED_PROJECT_ROOT, isWindows ? withoutDrive(file) : file);
}

/** `C:\frontmcp-project\src`, or `/C:/frontmcp-project/src` as the SDK joins it, as `/frontmcp-project/src`. */
function withoutDrive(file: string): string {
  return file.replace(/^\/?[A-Za-z]:(?=[\\/])/, '').replace(/\\/g, '/');
}
