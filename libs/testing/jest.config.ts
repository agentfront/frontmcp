const { readFileSync } = require('fs');

// Reading the SWC compilation config for the spec files
const swcJestConfig = JSON.parse(readFileSync(`${__dirname}/.spec.swcrc`, 'utf-8'));

// Disable .swcrc look-up by SWC core because we're passing in swcJestConfig ourselves
swcJestConfig.swcrc = false;

module.exports = {
  displayName: '@frontmcp/testing',
  preset: '../../jest.preset.js',
  testEnvironment: 'node',
  transform: {
    '^.+\\.[tj]s$': ['@swc/jest', swcJestConfig],
  },
  transformIgnorePatterns: ['node_modules/(?!(jose|entities)/)'],
  moduleFileExtensions: ['ts', 'js', 'html'],
  moduleNameMapper: {
    ...require('../../jest.imports-mapper'),
    '^@frontmcp/testing/setup$': '<rootDir>/src/setup.ts',
  },
  coverageDirectory: '../../coverage/unit/testing',
  coverageThreshold: {
    global: {
      statements: 18,
      branches: 17,
      functions: 20,
      lines: 18,
    },
  },
};
