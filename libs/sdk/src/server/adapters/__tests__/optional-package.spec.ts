// A package the host loads when installed: only the named packages being missing counts as "not installed".
import { optionalPackage } from '../optional-package';

const missing = (name: string, from = '/app/node_modules/@frontmcp/host-express/index.js') =>
  Object.assign(new Error(`Cannot find module '${name}'\nRequire stack:\n- ${from}`), { code: 'MODULE_NOT_FOUND' });

const failingWith = (error: Error) => () => {
  throw error;
};

describe('optionalPackage', () => {
  const names = ['@frontmcp/host-express', 'express', 'cors'];

  it('returns the package when it loads', () => {
    expect(optionalPackage(() => 'loaded', names)).toBe('loaded');
  });

  it.each(['@frontmcp/host-express', 'express', 'cors', 'express/lib/router'])(
    'returns undefined when %s is missing',
    (name) => {
      expect(optionalPackage(failingWith(missing(name)), names)).toBeUndefined();
    },
  );

  it('throws when another module the package needs is missing', () => {
    const error = missing('body-parser', '/app/node_modules/express/lib/express.js');

    expect(() => optionalPackage(failingWith(error), names)).toThrow(error);
  });

  it('throws for a package whose name only starts with a named one', () => {
    expect(() => optionalPackage(failingWith(missing('express-session')), names)).toThrow(/express-session/);
  });

  it('throws an error other than a missing module', () => {
    expect(() => optionalPackage(failingWith(new Error('boom')), names)).toThrow('boom');
  });
});
