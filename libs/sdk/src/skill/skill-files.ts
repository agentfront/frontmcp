// file: libs/sdk/src/skill/skill-files.ts

import {
  fileExists as diskFileExists,
  lstat as diskLstat,
  readdir as diskReaddir,
  readFile as diskReadFile,
  readFileBuffer as diskReadFileBuffer,
  realpath as diskRealpath,
  stat as diskStat,
} from '@frontmcp/utils';

/** What skills read of a file's or folder's state; Node's `Stats` has it. */
export interface SkillFileStats {
  size: number;
  mtime: Date;
  mtimeMs: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/** The file functions skills are read with, each as Node's of the same name. */
export interface SkillFileReader {
  /** The folder a relative path starts from; the working directory when unset. */
  readonly projectDir?: string;
  fileExists(path: string): Promise<boolean>;
  lstat(path: string): Promise<SkillFileStats>;
  readdir(path: string): Promise<string[]>;
  readFile(path: string, encoding: 'utf-8'): Promise<string>;
  readFileBuffer(path: string): Promise<Buffer>;
  realpath(path: string): Promise<string>;
  stat(path: string): Promise<SkillFileStats>;
}

// Where skill files are read: the disk, or the files of a bundle that runs without one
export let fileExists: SkillFileReader['fileExists'] = diskFileExists;
export let lstat: SkillFileReader['lstat'] = diskLstat;
export let readdir: SkillFileReader['readdir'] = diskReaddir;
export let readFile: SkillFileReader['readFile'] = diskReadFile;
export let readFileBuffer: SkillFileReader['readFileBuffer'] = diskReadFileBuffer;
export let realpath: SkillFileReader['realpath'] = diskRealpath;
export let stat: SkillFileReader['stat'] = diskStat;
export let projectDir: string | undefined;

const disk: SkillFileReader = {
  fileExists: diskFileExists,
  lstat: diskLstat,
  readdir: diskReaddir,
  readFile: diskReadFile,
  readFileBuffer: diskReadFileBuffer,
  realpath: diskRealpath,
  stat: diskStat,
};

/** Read skill files with `reader` instead of from the disk, or from the disk again without one. */
export function readSkillFilesWith(reader: SkillFileReader = disk): void {
  projectDir = reader.projectDir;
  fileExists = (path) => reader.fileExists(path);
  lstat = (path) => reader.lstat(path);
  readdir = (path) => reader.readdir(path);
  readFile = (path, encoding) => reader.readFile(path, encoding);
  readFileBuffer = (path) => reader.readFileBuffer(path);
  realpath = (path) => reader.realpath(path);
  stat = (path) => reader.stat(path);
}
