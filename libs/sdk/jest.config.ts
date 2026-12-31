const { readFileSync } = require('fs');

// Reading the SWC compilation config for the spec files
const swcJestConfig = JSON.parse(readFileSync(`${__dirname}/.spec.swcrc`, 'utf-8'));

// Disable .swcrc look-up by SWC core because we're passing in swcJestConfig ourselves
swcJestConfig.swcrc = false;

module.exports = {
  displayName: '@frontmcp/sdk',
  preset: '../../jest.preset.js',
  testEnvironment: 'node',
  // Many tests start a whole server, for which a busy CI machine takes longer than the 5 seconds of Jest
  testTimeout: 20_000,
  roots: require('../../jest.security-specs')(__dirname, 'sdk'),
  // The Node 24 worker SIGSEGV is a V8 Sparkplug bug (nodejs/node#62393): project.json runs Jest with --no-sparkplug.
  maxWorkers: '50%',
  // Recycle a worker once its heap grows past this limit. Coverage instrumentation
  // over the full suite otherwise accumulates until a worker hits the default
  // ~2GB old-space ceiling and dies with "JavaScript heap out of memory" — which
  // is what fails `sdk:test --coverage` on lower-RAM / low-core CI runners (where
  // `'50%'` collapses toward a single worker that must hold the whole suite).
  // Recycling caps per-worker memory so the run completes regardless of core count.
  workerIdleMemoryLimit: '512MB',
  transform: {
    '^.+\\.[tj]s$': ['@swc/jest', swcJestConfig],
  },
  transformIgnorePatterns: ['node_modules/(?!(jose|entities|arktype|@ark)/)'],
  moduleFileExtensions: ['ts', 'js', 'html'],
  coverageDirectory: '../../coverage/unit/sdk',
  // SDK has extensive coverage gaps - using lower threshold for incremental improvement
  // TODO: Increase thresholds as more tests are added
  coverageThreshold: {
    global: {
      statements: 38,
      branches: 22,
      functions: 36,
      lines: 38,
    },
  },
  // Only collect coverage from SDK source files
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.d.ts',
    '!src/**/index.ts',
    // Exclude test utilities - they shouldn't be counted for coverage
    '!src/__test-utils__/**',
  ],
  // Map @frontmcp/uipack imports to the built dist for tests
  moduleNameMapper: {
    ...require('../../jest.imports-mapper'),
    '^@frontmcp/uipack$': '<rootDir>/../uipack/dist/index.js',
    '^@frontmcp/uipack/(.*)$': '<rootDir>/../uipack/dist/$1/index.js',
    '^@frontmcp/ui$': '<rootDir>/../ui/dist/index.js',
    '^@frontmcp/ui/(.*)$': '<rootDir>/../ui/dist/$1/index.js',
    '^@frontmcp/auth$': '<rootDir>/../auth/src/index.ts',
    '^@frontmcp/auth/schemas$': '<rootDir>/../auth/src/schemas.ts',
    // Pinned so a spec's jest.mock and the code's lazy require resolve it the same way, built or not.
    '^@frontmcp/storage-sqlite$': '<rootDir>/../storage-sqlite/src/index.ts',
    '^@frontmcp/utils$': '<rootDir>/../utils/src/index.ts',
    // @frontmcp/host-express on its source, with the SDK it imports on this source too, built or not
    '^@frontmcp/host-express$': '<rootDir>/../host-express/src/index.ts',
    '^@frontmcp/sdk$': '<rootDir>/src/index.ts',
    '^@frontmcp/utils/crypto/node$': '<rootDir>/../utils/src/crypto/node.ts',
  },
};
