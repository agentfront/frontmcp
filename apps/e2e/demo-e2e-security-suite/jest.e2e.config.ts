import { createRequire } from 'module';

import type { Config } from '@jest/types';

const require = createRequire(import.meta.url);
const e2eCoveragePreset = require('../../../jest.e2e.coverage.preset.js');

const config: Config.InitialOptions = {
  displayName: 'demo-e2e-security-suite',
  preset: '../../../jest.preset.js',
  testEnvironment: 'node',
  testMatch: ['<rootDir>/e2e/**/*.e2e.spec.ts'],
  testTimeout: 180000,
  maxWorkers: 1,
  setupFiles: ['<rootDir>/e2e/security-entry.setup.ts'],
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
    '^@frontmcp/plugin-cache$': '<rootDir>/../../../plugins/plugin-cache/src/index.ts',
    '^@frontmcp/plugin-remember$': '<rootDir>/../../../plugins/plugin-remember/src/index.ts',
  },
  coverageDirectory: '../../../coverage/e2e/demo-e2e-security-suite',
  ...e2eCoveragePreset,
};

export default config;
