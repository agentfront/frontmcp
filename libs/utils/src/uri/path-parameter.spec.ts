import { pathParameterProblem } from './path-parameter';

const NO_SEPARATOR = "cannot contain '/' or '\\'";
const SEMICOLON = "cannot start with ';', '.;' or '..;'";
const SEGMENTS = "cannot have a segment that is empty, '.' or '..', or that starts with ';', '.;' or '..;'";

describe('pathParameterProblem', () => {
  it.each(['42', 'v1.2', '...', ' ', 'a b', '%2e%2e', 'a%2Fb', '@scope', '日本', 'a;v=1', '...;v', 'a..;'])(
    'accepts %j',
    (value) => {
      expect(pathParameterProblem(value)).toBeUndefined();
    },
  );

  it.each([
    ['', 'cannot be empty'],
    ['.', "cannot be '.' or '..'"],
    ['..', "cannot be '.' or '..'"],
    ['.;', SEMICOLON],
    [';', SEMICOLON],
    [';v=1', SEMICOLON],
    ['..;', SEMICOLON],
    ['..;v=1', SEMICOLON],
    ['..;a;b', SEMICOLON],
    ['group/project', NO_SEPARATOR],
    ['/', NO_SEPARATOR],
    ['a/', NO_SEPARATOR],
    ['a\\b', NO_SEPARATOR],
    ['\\', NO_SEPARATOR],
  ])('refuses %j: %s', (value, problem) => {
    expect(pathParameterProblem(value)).toBe(problem);
    expect(pathParameterProblem(value, { allowSlashes: false })).toBe(problem);
    expect(pathParameterProblem(value, { allowSlashes: undefined })).toBe(problem);
  });

  describe('with allowSlashes', () => {
    it.each([
      '42',
      'group/project',
      'a/b/c',
      '@scope/package',
      'v1.2/...',
      'a/.b',
      'a%2Fb',
      'x%2e/y',
      'a;v=1/b',
      'a/...;v',
    ])('accepts %j', (value) => {
      expect(pathParameterProblem(value, { allowSlashes: true })).toBeUndefined();
    });

    it.each([
      ['', 'cannot be empty'],
      ['..', "cannot be '.' or '..'"],
      ['/', SEGMENTS],
      ['/a', SEGMENTS],
      ['a/', SEGMENTS],
      ['a//b', SEGMENTS],
      ['a/./b', SEGMENTS],
      ['a/../b', SEGMENTS],
      ['../b', SEGMENTS],
      ['a/..', SEGMENTS],
      ['a/%2e/b', SEGMENTS],
      ['a/%2E%2e/b', SEGMENTS],
      ['a/.%2E', SEGMENTS],
      ['%2e%2e', SEGMENTS],
      ['..;v=1', SEMICOLON],
      ['a/..;/b', SEGMENTS],
      ['a/;v=1/b', SEGMENTS],
      ['a/%3Bv', SEGMENTS],
      ['a/.;v=1', SEGMENTS],
      ['%2e%2E;v', SEGMENTS],
      ['a/..%3Bv/b', SEGMENTS],
      ['a\\b', "cannot contain '\\'"],
      ['a/b\\c', "cannot contain '\\'"],
    ])('refuses %j: %s', (value, problem) => {
      expect(pathParameterProblem(value, { allowSlashes: true })).toBe(problem);
    });
  });
});
