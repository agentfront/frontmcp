module.exports = {
  displayName: 'adapter-openapi',
  preset: '../../jest.preset.js',
  testEnvironment: 'node',
  roots: require('../../jest.security-specs')(__dirname, 'adapter-openapi'),
  transform: {
    '^.+\\.[tj]s$': [
      '@swc/jest',
      {
        jsc: {
          target: 'es2022',
          parser: {
            syntax: 'typescript',
            decorators: true,
            dynamicImport: true,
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
  transformIgnorePatterns: ['node_modules/(?!(jose|entities|mcp-from-openapi|@apidevtools/json-schema-ref-parser)/)'],
  moduleNameMapper: {
    ...require('../../jest.imports-mapper'),
    // The example imports the adapter by its published name
    '^@frontmcp/adapter-openapi$': '<rootDir>/src/index.ts',
  },
  moduleFileExtensions: ['ts', 'js', 'html'],
  coverageDirectory: '../../coverage/unit/adapter-openapi',
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.spec.ts',
    '!src/**/index.ts',
    '!src/**/*.d.ts',
    '!src/**/*.types.ts', // Exclude type definition files from coverage
  ],
  // Override coverage thresholds for adapter-openapi package
  // Lower thresholds account for untestable decorator metadata and class properties
  coverageThreshold: {
    global: {
      statements: 90,
      branches: 85,
      functions: 80,
      lines: 90,
    },
  },
};
