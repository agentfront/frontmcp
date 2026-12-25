module.exports = {
  displayName: 'plugin-cache',
  preset: '../../jest.preset.js',
  testEnvironment: 'node',
  roots: require('../../jest.security-specs')(__dirname, 'plugin-cache'),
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
  transformIgnorePatterns: ['node_modules/(?!(jose|entities)/)'],
  moduleNameMapper: {
    ...require('../../jest.imports-mapper'),
    '^@frontmcp/sdk$': '<rootDir>/../../libs/sdk/src/index.ts',
    // The example imports the plugin by its published name
    '^@frontmcp/plugin-cache$': '<rootDir>/src/index.ts',
  },
  moduleFileExtensions: ['ts', 'js', 'html'],
  coverageDirectory: '../../coverage/unit/plugin-cache',
  // `index.ts` only re-exports; the example loads it
  coveragePathIgnorePatterns: ['/node_modules/', '<rootDir>/src/index.ts'],
  coverageThreshold: {
    global: {
      statements: 98,
      branches: 92,
      functions: 100,
      lines: 98,
    },
  },
  setupFilesAfterEnv: ['reflect-metadata'],
};
