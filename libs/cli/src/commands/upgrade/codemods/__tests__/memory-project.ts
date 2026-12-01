import * as ts from 'typescript';

import { runCodemod, type Codemod, type CodemodReport } from '../codemod';

export interface MemoryRun {
  files: Record<string, string>;
  report: CodemodReport;
}

/** Runs a codemod over in-memory files: `package.json` paths are manifests, the rest source files. */
export function runOnFiles(codemod: Codemod, files: Record<string, string>): MemoryRun {
  const contents = new Map(Object.entries(files));
  const paths = [...contents.keys()];
  const report = runCodemod(codemod, {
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
