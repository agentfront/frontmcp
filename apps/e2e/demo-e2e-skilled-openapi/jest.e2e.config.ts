import { createRequire } from 'module';

import type { Config } from '@jest/types';

const require = createRequire(import.meta.url);
// Annotate the require() result so we don't leak an implicit `any` into the
// merged config below (CodeRabbit on PR #420; per CLAUDE.md, avoid `any`).
const e2eCoveragePreset = require('../../../jest.e2e.coverage.preset.js') as Partial<Config.InitialOptions>;

const config: Config.InitialOptions = {
  displayName: 'demo-e2e-skilled-openapi',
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
    '^@frontmcp/adapter-openapi$': '<rootDir>/../../../adapters/adapter-openapi/src/index.ts',
    '^@frontmcp/adapter-openapi/output-schema$': '<rootDir>/../../../adapters/adapter-openapi/src/output-schema.ts',
    '^@frontmcp/adapters$': '<rootDir>/../../../libs/adapters/src/index.ts',
    '^@frontmcp/adapters/openapi$': '<rootDir>/../../../libs/adapters/src/openapi/index.ts',
    '^@frontmcp/adapters/skills$': '<rootDir>/../../../libs/adapters/src/skills/index.ts',
    '^@frontmcp/skill-bundles$': '<rootDir>/../../../libs/skill-bundles/src/index.ts',
    '^@frontmcp/auth$': '<rootDir>/../../../libs/auth/src/index.ts',
    '^@frontmcp/auth/schemas$': '<rootDir>/../../../libs/auth/src/schemas.ts',
    '^@frontmcp/utils$': '<rootDir>/../../../libs/utils/src/index.ts',
    '^@frontmcp/plugin-skilled-openapi$': '<rootDir>/../../../plugins/plugin-skilled-openapi/src/index.ts',
  },
  coverageDirectory: '../../../coverage/e2e/demo-e2e-skilled-openapi',
  ...e2eCoveragePreset,
};

export default config;
