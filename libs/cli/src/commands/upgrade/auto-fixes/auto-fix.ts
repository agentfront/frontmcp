import type { TypeScript } from './typescript';

export interface AutoFixNote {
  file: string;
  line: number;
  message: string;
}

export interface AutoFixContext {
  ts: TypeScript;
  sourceFiles: string[];
  manifests: string[];
  read(file: string): string;
  write(file: string, text: string): void;
  /** Code the automatic fix recognised but left alone, for a person to look at. */
  note(file: string, line: number, message: string): void;
}

export interface AutoFix {
  id: string;
  run(context: AutoFixContext): void;
}

export interface AutoFixReport {
  id: string;
  changedFiles: string[];
  notes: AutoFixNote[];
}

export interface FileStore {
  read(file: string): string;
  write(file: string, text: string): void;
}

export interface AutoFixProject {
  ts: TypeScript;
  sourceFiles: string[];
  manifests: string[];
  files: FileStore;
}

export function runAutoFix(autoFix: AutoFix, project: AutoFixProject): AutoFixReport {
  const changedFiles = new Set<string>();
  const notes: AutoFixNote[] = [];
  autoFix.run({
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
  return { id: autoFix.id, changedFiles: [...changedFiles].sort(), notes };
}
