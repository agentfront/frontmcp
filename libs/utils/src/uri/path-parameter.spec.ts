import { pathParameterProblem } from './path-parameter';

const NO_SEPARATOR = "cannot contain '/' or '\\'";
const SEGMENTS = "cannot have an empty, '.' or '..' segment";

describe('pathParameterProblem', () => {
  it.each(['42', 'v1.2', '...', ' ', 'a b', '%2e%2e', 'a%2Fb', '@scope', '日本'])('accepts %j', (value) => {
    expect(pathParameterProblem(value)).toBeUndefined();
  });

  it.each([
    ['', 'cannot be empty'],
    ['.', "cannot be '.' or '..'"],
    ['..', "cannot be '.' or '..'"],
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
    it.each(['42', 'group/project', 'a/b/c', '@scope/package', 'v1.2/...', 'a/.b', 'a%2Fb', 'x%2e/y'])(
      'accepts %j',
      (value) => {
        expect(pathParameterProblem(value, { allowSlashes: true })).toBeUndefined();
      },
    );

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
      ['a\\b', "cannot contain '\\'"],
      ['a/b\\c', "cannot contain '\\'"],
    ])('refuses %j: %s', (value, problem) => {
      expect(pathParameterProblem(value, { allowSlashes: true })).toBe(problem);
    });
  });
});
