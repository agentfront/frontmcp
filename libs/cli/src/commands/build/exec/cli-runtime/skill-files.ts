import * as fs from 'fs';
import * as path from 'path';

import { isHiddenBelow, isHiddenTarget } from '@frontmcp/utils';

/** A filter for copies of the skill folder `root`: leaves out names that begin with a dot, and links that lead to one. */
export function withoutHiddenFiles(root: string): (source: string) => boolean {
  const realRoot = realPathOf(root) ?? root;
  // A root such as `/work/src/../.claude/skills` reaches the filter written in the short way
  const shortRoot = path.resolve(root);
  return (source) => !isHiddenBelow(shortRoot, path.resolve(source)) && !isHiddenTarget(realRoot, realPathOf(source) ?? realRoot);
}

/** Undefined for a link that leads nowhere. */
function realPathOf(source: string): string | undefined {
  try {
    return fs.realpathSync(source);
  } catch {
    return undefined;
  }
}
