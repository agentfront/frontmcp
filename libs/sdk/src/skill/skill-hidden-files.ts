import { isHiddenBelow, isHiddenTarget, realpath } from '@frontmcp/utils';

/** Whether a skill keeps a file or folder below `root` to itself: a name begins with a dot, or a link leads to one that does. */
export async function isHiddenFile(root: string, path: string): Promise<boolean> {
  if (isHiddenBelow(root, path)) return true;
  try {
    const [realRoot, realFile] = await Promise.all([realpath(root), realpath(path)]);
    return isHiddenTarget(realRoot, realFile);
  } catch {
    // A link that leads nowhere
    return false;
  }
}
