module.exports = {
  displayName: 'plugin-codecall',
  preset: '../../jest.preset.js',
  testEnvironment: 'node',
  roots: require('../../jest.security-specs')(__dirname, 'plugin-codecall'),
  maxWorkers: '50%',
  // The flow specs start real servers on both runtimes; recycling a worker past this heap keeps a coverage run in memory
  workerIdleMemoryLimit: '512MB',
  // A spec's first script pays the sandbox's cold start, which can pass Jest's 5 s default on a loaded CI runner
  testTimeout: 20_000,
  transformIgnorePatterns: ['node_modules/(?!(jose|entities|@enclave-vm)/)'],
  moduleNameMapper: {
    ...require('../../jest.imports-mapper'),
    '^@frontmcp/sdk$': '<rootDir>/../../libs/sdk/src/index.ts',
    '^@frontmcp/plugin-cache$': '<rootDir>/../plugin-cache/src/index.ts',
    '^@frontmcp/plugin-approval$': '<rootDir>/../plugin-approval/src/index.ts',
    // The example imports the plugin by its published name
    '^@frontmcp/plugin-codecall$': '<rootDir>/src/index.ts',
  },
  transform: {
    '^.+\\.[tj]s$': [
      '@swc/jest',
      {
        jsc: {
          target: 'es2022',
          parser: {
            syntax: 'typescript',
            dynamicImport: true,
            decorators: true,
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
  coverageDirectory: '../../coverage/unit/plugin-codecall',
  // `index.ts` only re-exports; the example loads it
  coveragePathIgnorePatterns: ['/node_modules/', '<rootDir>/src/index.ts'],
  coverageThreshold: {
    global: {
      statements: 90,
      branches: 85,
      functions: 89,
      lines: 90,
    },
  },
  setupFilesAfterEnv: ['reflect-metadata'],
};
