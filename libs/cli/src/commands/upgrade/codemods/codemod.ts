import type { TypeScript } from './typescript';

export interface CodemodNote {
  file: string;
  line: number;
  message: string;
}

export interface CodemodContext {
  ts: TypeScript;
  sourceFiles: string[];
  manifests: string[];
  read(file: string): string;
  write(file: string, text: string): void;
  /** Code the codemod recognised but left alone, for a person to look at. */
  note(file: string, line: number, message: string): void;
}

export interface Codemod {
  id: string;
  run(context: CodemodContext): void;
}

export interface CodemodReport {
  id: string;
  changedFiles: string[];
  notes: CodemodNote[];
}

export interface FileStore {
  read(file: string): string;
  write(file: string, text: string): void;
}

export interface CodemodProject {
  ts: TypeScript;
  sourceFiles: string[];
  manifests: string[];
  files: FileStore;
}

export function runCodemod(codemod: Codemod, project: CodemodProject): CodemodReport {
  const changedFiles = new Set<string>();
  const notes: CodemodNote[] = [];
  codemod.run({
    ts: project.ts,
    sourceFiles: project.sourceFiles,
    manifests: project.manifests,
    read: (file) => project.files.read(file),
    write: (file, text) => {
      if (text === project.files.read(file)) return;
      project.files.write(file, text);
      changedFiles.add(file);
    },
    note: (file, line, message) => notes.push({ file, line, message }),
  });
  return { id: codemod.id, changedFiles: [...changedFiles].sort(), notes };
}
