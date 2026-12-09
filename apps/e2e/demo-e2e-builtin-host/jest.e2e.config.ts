import type { Config } from '@jest/types';

// The specs load the built @frontmcp/sdk and @frontmcp/testing, as a project installs them
const config: Config.InitialOptions = {
  displayName: 'demo-e2e-builtin-host',
  preset: '../../../jest.preset.js',
  testEnvironment: 'node',
  forceExit: true,
  testMatch: ['<rootDir>/e2e/**/*.e2e.spec.ts'],
  testTimeout: 60000,
  maxWorkers: 1,
  setupFilesAfterEnv: ['<rootDir>/../../../libs/testing/dist/setup.js'],
  transformIgnorePatterns: ['node_modules/(?!(jose|entities)/)'],
  transform: {
    '^.+\\.[tj]s$': ['@swc/jest', { jsc: { parser: { syntax: 'typescript' }, target: 'es2022' } }],
  },
  moduleNameMapper: {
    '^@frontmcp/sdk$': '<rootDir>/../../../libs/sdk/dist/index.js',
    '^@frontmcp/testing$': '<rootDir>/../../../libs/testing/dist/index.js',
  },
};

export default config;
