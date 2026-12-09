import { jestTransformIgnorePatterns } from './jest-config';

const patterns = (): string[] => new Function(`return ${jestTransformIgnorePatterns()}`)() as string[];
const isIgnored = (filePath: string) => patterns().some((pattern) => new RegExp(pattern).test(filePath));

describe('jestTransformIgnorePatterns', () => {
  it.each([
    '/proj/node_modules/entities/dist/index.js',
    '/proj/node_modules/@frontmcp/uipack/node_modules/entities/dist/index.js',
    '/proj/node_modules/.pnpm/entities@9.0.0/node_modules/entities/dist/index.js',
    '/proj/node_modules/jose/dist/webapi/index.js',
    '/proj/node_modules/@frontmcp/auth/node_modules/jose/dist/webapi/index.js',
    '/proj/node_modules/.pnpm/jose@6.2.3/node_modules/jose/dist/webapi/index.js',
    'C:\\proj\\node_modules\\@frontmcp\\uipack\\node_modules\\entities\\dist\\index.js',
  ])('transforms the ESM-only dependency at %s', (filePath) => {
    expect(isIgnored(filePath)).toBe(false);
  });

  it.each([
    '/proj/node_modules/lodash/index.js',
    '/proj/node_modules/.pnpm/lodash@4.17.21/node_modules/lodash/index.js',
    '/proj/node_modules/@frontmcp/uipack/dist/index.js',
    '/proj/node_modules/entities/node_modules/lodash/index.js',
  ])('still ignores %s', (filePath) => {
    expect(isIgnored(filePath)).toBe(true);
  });

  it('never ignores the project sources', () => {
    expect(isIgnored('/proj/src/tools/add.tool.ts')).toBe(false);
  });
});
