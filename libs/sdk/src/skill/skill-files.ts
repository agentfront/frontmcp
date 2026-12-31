// file: libs/sdk/src/skill/skill-files.ts

import { fileExists, lstat, readdir, readFile, readFileBuffer, realpath, stat } from '@frontmcp/utils';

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

export const disk: SkillFileReader = { fileExists, lstat, readdir, readFile, readFileBuffer, realpath, stat };

/** Where skill files are read: the disk, or the files of a bundle that runs without one. */
export let skillFiles: SkillFileReader = disk;

/** Read skill files with `reader` instead of from the disk, or from the disk again without one. */
export function readSkillFilesWith(reader: SkillFileReader = disk): void {
  skillFiles = reader;
}
