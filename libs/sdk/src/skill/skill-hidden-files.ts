import { isHiddenBelow, pathResolve } from '@frontmcp/utils';

import { skillFiles, type SkillFileReader } from './skill-files';

/**
 * Whether a skill keeps a file or folder to itself: a name below `root` begins with a dot, or a link there leads to
 * such a name. A folder outside `root` is one that the author named in the declaration, so its path hides nothing.
 */
export async function isHiddenFile(
  root: string,
  path: string,
  reader: Pick<SkillFileReader, 'realpath'> = skillFiles,
): Promise<boolean> {
  const [skillRoot, named] = [pathResolve(root), pathResolve(path)];
  const isInSkill = isInside(named, skillRoot);
  if (isInSkill && isHiddenBelow(skillRoot, named)) return true;
  try {
    const [realRoot, realFile] = await Promise.all([reader.realpath(root), reader.realpath(path)]);
    return (isInSkill || isInside(realFile, realRoot)) && isHiddenBelow(realRoot, realFile);
  } catch {
    // A link that leads nowhere
    return false;
  }
}

/**
 * Path-traversal guard: returns true iff `child` is inside `parent`.
 *
 * Normalises both sides to POSIX separators before the prefix check so
 * the guard works on Windows where `pathResolve()` returns
 * `C:\skill\assets\logo.png` and a hard-coded `/` separator would
 * mis-classify legitimate child paths as escapes.
 */
export function isInside(child: string, parent: string): boolean {
  const normChild = child.replace(/\\/g, '/');
  const normParent = parent.replace(/\\/g, '/');
  const parentPrefix = normParent.endsWith('/') ? normParent : `${normParent}/`;
  return normChild === normParent || normChild.startsWith(parentPrefix);
}
