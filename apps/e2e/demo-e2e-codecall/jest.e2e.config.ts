import { createRequire } from 'module';

import type { Config } from '@jest/types';

// @ts-expect-error createRequire with import.meta.url
const require = createRequire(import.meta.url);
const e2eCoveragePreset = require('../../../jest.e2e.coverage.preset.js');

const config: Config.InitialOptions = {
  displayName: 'demo-e2e-codecall',
  preset: '../../../jest.preset.js',
  testEnvironment: 'node',
  testMatch: ['<rootDir>/e2e/**/*.e2e.spec.ts'],
  testTimeout: 60000,
  maxWorkers: 1,
  setupFilesAfterEnv: ['<rootDir>/../../../libs/testing/src/setup.ts'],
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
    '^@frontmcp/plugins(.*)$': '<rootDir>/../../../libs/plugins/src$1',
  },
  coverageDirectory: '../../../coverage/e2e/demo-e2e-codecall',
  ...e2eCoveragePreset,
};

export default config;
