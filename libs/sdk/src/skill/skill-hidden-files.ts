import { isHiddenBelow, pathResolve } from '@frontmcp/utils';

import { skillFiles } from './skill-files';

/** Whether a skill keeps a file or folder below `root` to itself: a name begins with a dot, or a link leads to one that does. */
export async function isHiddenFile(root: string, path: string): Promise<boolean> {
  if (isHiddenBelow(pathResolve(root), pathResolve(path))) return true;
  try {
    const [realRoot, realFile] = await Promise.all([skillFiles.realpath(root), skillFiles.realpath(path)]);
    return isHiddenBelow(realRoot, realFile);
  } catch {
    // A link that leads nowhere
    return false;
  }
}
