import type { Config } from '@jest/types';

const config: Config.InitialOptions = {
  displayName: 'demo-e2e-redis-perf',
  preset: '../../../jest.preset.js',
  testEnvironment: 'node',
  forceExit: true,
  testMatch: ['<rootDir>/e2e/**/*.perf.spec.ts'],
  testTimeout: 120000,
  maxWorkers: 1,
  setupFilesAfterEnv: [
    '<rootDir>/../../../libs/testing/src/setup.ts',
    '<rootDir>/../../../libs/testing/src/perf/perf-setup.ts',
  ],
  transformIgnorePatterns: ['node_modules/(?!(jose|entities)/)'],
  transform: {
    '^.+\\.[tj]s$': [
      '@swc/jest',
      {
        jsc: {
          parser: {
            syntax: 'typescript',
            decorators: true,
          },
          transform: {
            decoratorMetadata: true,
          },
          target: 'es2022',
        },
      },
    ],
  },
  moduleNameMapper: {
    '^@frontmcp/testing$': '<rootDir>/../../../libs/testing/src/index.ts',
    '^@frontmcp/sdk$': '<rootDir>/../../../libs/sdk/src/index.ts',
    '^@frontmcp/adapters$': '<rootDir>/../../../libs/adapters/src/index.ts',
    '^@frontmcp/auth$': '<rootDir>/../../../libs/auth/src/index.ts',
    '^@frontmcp/auth/schemas$': '<rootDir>/../../../libs/auth/src/schemas.ts',
    '^@frontmcp/utils$': '<rootDir>/../../../libs/utils/src/index.ts',
  },
  reporters: [
    'default',
    [
      '<rootDir>/../../../libs/testing/src/perf/jest-perf-reporter.js',
      {
        outputDir: 'perf-results/demo-e2e-redis',
        baselinePath: 'perf-results/baseline.json',
        verbose: true,
      },
    ],
  ],
};

export default config;
