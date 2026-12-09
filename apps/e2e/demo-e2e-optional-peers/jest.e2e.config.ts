import type { Config } from '@jest/types';

// The fixtures load the built @frontmcp/sdk, as a project installs it
const config: Config.InitialOptions = {
  displayName: 'demo-e2e-optional-peers',
  preset: '../../../jest.preset.js',
  testEnvironment: 'node',
  forceExit: true,
  testMatch: ['<rootDir>/e2e/**/*.e2e.spec.ts'],
  testTimeout: 60000,
  maxWorkers: 1,
  transformIgnorePatterns: ['node_modules/(?!(jose|entities)/)'],
  transform: {
    '^.+\\.[tj]s$': ['@swc/jest', { jsc: { parser: { syntax: 'typescript' }, target: 'es2022' } }],
  },
};

export default config;
