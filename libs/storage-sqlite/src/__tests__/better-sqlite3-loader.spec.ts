import { sep } from '@frontmcp/utils';

import { applicationNodeModules } from '../better-sqlite3-loader';

const at = (...parts: string[]) => `${sep}${parts.join(sep)}`;
const lookupFrom = (...folder: string[]) =>
  folder.map((_, end) => at(...folder.slice(0, folder.length - end), 'node_modules')).concat(at('node_modules'));

describe('applicationNodeModules', () => {
  it('is the node_modules an install of the package is under', () => {
    const lookup = lookupFrom('app', 'node_modules', '@frontmcp', 'storage-sqlite', 'dist');

    expect(applicationNodeModules(lookup, () => true)).toBe(at('app', 'node_modules'));
  });

  it('is the node_modules beside the package.json above a bundle of the application, not the first folder looked in', () => {
    const lookup = lookupFrom('app', 'dist');
    const manifests = new Set([at('app')]);

    expect(lookup[0]).toBe(at('app', 'dist', 'node_modules'));
    expect(applicationNodeModules(lookup, (directory) => manifests.has(directory))).toBe(at('app', 'node_modules'));
  });

  it('is none for a bundle with no package.json above it, so an install above is not trusted for being there', () => {
    expect(applicationNodeModules(lookupFrom('app', 'dist'), () => false)).toBeUndefined();
  });
});
