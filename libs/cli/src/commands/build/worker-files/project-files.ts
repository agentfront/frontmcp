import * as path from 'path';

import { lstat, readdir, readFileBuffer, realpath, stat } from '@frontmcp/utils';

/** The folder that stands for the project's in the bundle, so no path of the build machine is in it. */
export const BUNDLED_PROJECT_ROOT = '/frontmcp-project';

/** A bundled skill file, as `registerBundledFiles()` of `@frontmcp/sdk` takes it. */
export type BundledSkillFile = ({ text: string } | { base64: string }) & { modifiedAt: number };

export interface LeftOutFile {
  /** The path as the server names it, below {@link BUNDLED_PROJECT_ROOT} where it is in the project. */
  path: string;
  reason: string;
  /** The tool or skill it was asked for; unset for a skill folder that a module reads while it loads. */
  askedBy?: string;
}

const SECRET_NAMES = [
  /^\.(git|ssh|aws|azure|gnupg|kube|docker)$/i,
  /^\.env(\.(?!(example|sample|template)$).*)?$/i,
  /^\.dev\.vars(\..*)?$/i,
  /^\.(npmrc|yarnrc|netrc|pypirc|pgpass|htpasswd|git-credentials)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)$/i,
  /^(credentials|secrets?|service[-_]?account)(\.(json|ya?ml|toml|ini))?$/i,
  /.\.(env|pem|key|p12|pfx|p8|jks|keystore|kdbx|ppk)$/i,
];

/** Whether a path names a credential file, or leads through a folder named like one. */
export function isNamedLikeSecret(names: readonly string[]): boolean {
  return names.some((name) => SECRET_NAMES.some((pattern) => pattern.test(name)));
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

  /** The folders and name that lead from the project folder to a file on this machine; undefined for one outside it. */
  namesTo(diskPath: string): string[] | undefined {
    const relative = path.relative(this.realProjectDir, path.resolve(diskPath));
    return relative.startsWith('..') || path.isAbsolute(relative) ? undefined : relative.split(path.sep);
  }

  /** Where `file` leads with the links in it followed, below the bundled root; throws for a file that is left out. */
  private async resolve(file: string, lastLink: 'followed' | 'kept' = 'followed'): Promise<string> {
    const asked = bundledPathOf(file);
    if (asked !== BUNDLED_PROJECT_ROOT && !asked.startsWith(`${BUNDLED_PROJECT_ROOT}/`)) {
      throw this.leaveOut(
        file,
        'is not below the project folder: it is outside it, in a package, or made with process.cwd(). Write a path from ' +
          'the project folder, or from the module with new URL(..., import.meta.url); the files of a skill, and ' +
          'the pages of auth.ui, are found when a module of the project itself calls skill(), @Skill(), skillDir(), ' +
          '@App() or @FrontMcp() of @frontmcp/sdk',
      );
    }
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
      const target = this.namesTo(await realpath(this.onDisk(child)));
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
export function bundledPathOf(file: string): string {
  return path.posix.resolve(BUNDLED_PROJECT_ROOT, toPosix(file));
}

/** On Windows, the SDK's path functions give `C:\frontmcp-project\...` for a path below the bundled root. */
function toPosix(file: string): string {
  return path.sep === '\\' ? file.replace(/^[A-Za-z]:(?=[\\/])/, '').replace(/\\/g, '/') : file;
}
