module.exports = {
  displayName: 'plugin-remember',
  preset: '../../jest.preset.js',
  testEnvironment: 'node',
  roots: require('../../jest.security-specs')(__dirname, 'plugin-remember'),
  transformIgnorePatterns: ['/node_modules/(?!(jose|entities|@noble/hashes|@noble/ciphers)/)'],
  moduleNameMapper: {
    ...require('../../jest.imports-mapper'),
    '^@frontmcp/sdk$': '<rootDir>/../../libs/sdk/src/index.ts',
    '^@frontmcp/utils$': '<rootDir>/../../libs/utils/src/index.ts',
    // The example imports the plugin by its published name
    '^@frontmcp/plugin-remember$': '<rootDir>/src/index.ts',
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
  coverageDirectory: '../../coverage/unit/plugin-remember',
  // `index.ts` only re-exports; the example loads it
  coveragePathIgnorePatterns: ['/node_modules/', '<rootDir>/src/index.ts'],
  coverageThreshold: {
    global: {
      statements: 87,
      branches: 78,
      functions: 86,
      lines: 87,
    },
  },
  setupFilesAfterEnv: ['reflect-metadata'],
};
