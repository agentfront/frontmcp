module.exports = {
  displayName: 'plugin-skilled-openapi',
  preset: '../../jest.preset.js',
  testEnvironment: 'node',
  roots: require('../../jest.security-specs')(__dirname, 'plugin-skilled-openapi'),
  transformIgnorePatterns: ['node_modules/(?!(jose|entities)/)'],
  moduleNameMapper: {
    ...require('../../jest.imports-mapper'),
    '^@frontmcp/sdk$': '<rootDir>/../../libs/sdk/src/index.ts',
    '^@frontmcp/adapter-openapi$': '<rootDir>/../../adapters/adapter-openapi/src/index.ts',
    '^@frontmcp/adapter-openapi/document-loader$': '<rootDir>/../../adapters/adapter-openapi/src/document-loader.ts',
    '^@frontmcp/adapter-openapi/output-schema$': '<rootDir>/../../adapters/adapter-openapi/src/output-schema.ts',
    // The old name of skill-bundles, which a spec can still import
    '^@frontmcp/adapters/skills$': '<rootDir>/../../libs/adapters/src/skills/index.ts',
    '^@frontmcp/skill-bundles$': '<rootDir>/../../libs/skill-bundles/src/index.ts',
    '^@frontmcp/auth$': '<rootDir>/../../libs/auth/src/index.ts',
    '^@frontmcp/auth/schemas$': '<rootDir>/../../libs/auth/src/schemas.ts',
    '^@frontmcp/utils$': '<rootDir>/../../libs/utils/src/index.ts',
    // The example imports the plugin by its published name
    '^@frontmcp/plugin-skilled-openapi$': '<rootDir>/src/index.ts',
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
  coverageDirectory: '../../coverage/unit/plugin-skilled-openapi',
  coverageThreshold: {
    global: {
      // Thresholds reflect the achievable plateau for v1.2 — the saas-pull
      // schedulePoll branches and skilled-openapi.plugin DI bootstrap are
      // exercised end-to-end in the demo app rather than unit-tested.
      statements: 92,
      branches: 87,
      functions: 87,
      lines: 93,
    },
  },
  setupFilesAfterEnv: ['reflect-metadata'],
};
