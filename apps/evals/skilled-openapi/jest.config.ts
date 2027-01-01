import type { Config } from '@jest/types';

const config: Config.InitialOptions = {
  displayName: 'evals-skilled-openapi',
  preset: '../../../jest.preset.js',
  testEnvironment: 'node',
  testTimeout: 120_000,
  transformIgnorePatterns: ['node_modules/(?!(jose|entities)/)'],
  transform: {
    '^.+\\.[tj]s$': [
      '@swc/jest',
      {
        jsc: {
          parser: { syntax: 'typescript', decorators: true },
          transform: { decoratorMetadata: true },
          target: 'es2022',
        },
      },
    ],
  },
  moduleNameMapper: {
    '^@frontmcp/testing$': '<rootDir>/../../../libs/testing/src/index.ts',
    '^@frontmcp/sdk$': '<rootDir>/../../../libs/sdk/src/index.ts',
    '^@frontmcp/adapter-openapi$': '<rootDir>/../../../adapters/adapter-openapi/src/index.ts',
    '^@frontmcp/adapter-openapi/document-loader$': '<rootDir>/../../../adapters/adapter-openapi/src/document-loader.ts',
    '^@frontmcp/adapter-openapi/output-schema$': '<rootDir>/../../../adapters/adapter-openapi/src/output-schema.ts',
    '^@frontmcp/skill-bundles$': '<rootDir>/../../../libs/skill-bundles/src/index.ts',
    '^@frontmcp/auth$': '<rootDir>/../../../libs/auth/src/index.ts',
    '^@frontmcp/auth/schemas$': '<rootDir>/../../../libs/auth/src/schemas.ts',
    '^@frontmcp/utils$': '<rootDir>/../../../libs/utils/src/index.ts',
  },
  collectCoverageFrom: ['src/**/*.ts', '!src/**/*.spec.ts', '!src/main.ts'],
  coverageDirectory: '../../../coverage/unit/evals-skilled-openapi',
};

export default config;
