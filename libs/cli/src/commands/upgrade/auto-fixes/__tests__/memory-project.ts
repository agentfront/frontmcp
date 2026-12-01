import * as ts from 'typescript';

import { runAutoFix, type AutoFix, type AutoFixReport } from '../auto-fix';

export interface MemoryRun {
  files: Record<string, string>;
  report: AutoFixReport;
}

/** Runs an automatic fix over in-memory files: `package.json` paths are manifests, the rest source files. */
export function runOnFiles(autoFix: AutoFix, files: Record<string, string>): MemoryRun {
  const contents = new Map(Object.entries(files));
  const paths = [...contents.keys()];
  const report = runAutoFix(autoFix, {
    ts,
    sourceFiles: paths.filter((file) => !file.endsWith('package.json')),
    manifests: paths.filter((file) => file.endsWith('package.json')),
    files: {
      read: (file) => contents.get(file) ?? '',
      write: (file, text) => contents.set(file, text),
    },
  });
  return { files: Object.fromEntries(contents), report };
}
