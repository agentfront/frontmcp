module.exports = {
  displayName: 'plugin-dashboard',
  preset: '../../jest.preset.js',
  testEnvironment: 'node',
  roots: require('../../jest.security-specs')(__dirname, 'plugin-dashboard'),
  transformIgnorePatterns: ['node_modules/(?!(jose|entities)/)'],
  moduleNameMapper: {
    ...require('../../jest.imports-mapper'),
    '^@frontmcp/sdk$': '<rootDir>/../../libs/sdk/src/index.ts',
    // The example imports the plugin by its published name
    '^@frontmcp/plugin-dashboard$': '<rootDir>/src/index.ts',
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
  coverageDirectory: '../../coverage/unit/plugin-dashboard',
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.spec.ts',
    '!src/**/*.d.ts',
    '!src/**/index.ts',
    '!src/shared/types.ts', // Pure type definitions
  ],
  coverageThreshold: {
    global: {
      statements: 80,
      branches: 55,
      functions: 80,
      lines: 80,
    },
  },
  setupFilesAfterEnv: ['reflect-metadata'],
};
