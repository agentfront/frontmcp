module.exports = {
  displayName: '@frontmcp/cli',
  preset: '../../jest.preset.js',
  testEnvironment: 'node',
  roots: require('../../jest.security-specs')(__dirname, 'cli'),
  testMatch: ['**/__tests__/**/*.spec.ts'],
  testPathIgnorePatterns: ['/node_modules/', '/dist/'],
  // ESM-only packages: commander 15, @clack/prompts 1 and its deps, @rspack/core 2.
  transformIgnorePatterns: [
    'node_modules/(?!(jose|entities|commander|@clack|sisteransi|fast-wrap-ansi|fast-string-width|fast-string-truncated-width|@rspack/core)/)',
  ],
  transform: {
    '^.+\\.[tj]s$': [
      '@swc/jest',
      {
        jsc: {
          target: 'es2022',
          parser: {
            syntax: 'typescript',
            decorators: true,
            dynamicImport: true,
          },
          transform: {
            decoratorMetadata: true,
            legacyDecorator: true,
          },
          keepClassNames: true,
          externalHelpers: true,
          loose: true,
        },
        module: {
          type: 'es6',
        },
        sourceMaps: true,
        swcrc: false,
      },
    ],
  },
  moduleFileExtensions: ['ts', 'js', 'html'],
  moduleNameMapper: {
    ...require('../../jest.imports-mapper'),
    '^@frontmcp/testing/setup$': '<rootDir>/../testing/src/setup.ts',
  },
  coverageDirectory: '../../coverage/unit/cli',
  collectCoverageFrom: ['src/**/*.ts', '!src/**/*.d.ts', '!src/**/index.ts', '!src/core/cli.ts'],
  coverageThreshold: {
    global: {
      statements: 47,
      branches: 47,
      functions: 53,
      lines: 46,
    },
  },
};
