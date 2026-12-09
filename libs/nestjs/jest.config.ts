module.exports = {
  displayName: 'nestjs',
  preset: '../../jest.preset.js',
  testEnvironment: 'node',
  roots: require('../../jest.security-specs')(__dirname, 'nestjs'),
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
  transformIgnorePatterns: ['node_modules/(?!(jose|entities|@nestjs)/)'],
  moduleNameMapper: {
    ...require('../../jest.imports-mapper'),
    '^@frontmcp/sdk$': '<rootDir>/../sdk/src/index.ts',
    '^@frontmcp/utils$': '<rootDir>/../utils/src/index.ts',
  },
  moduleFileExtensions: ['ts', 'js', 'html'],
  coverageDirectory: '../../coverage/unit/nestjs',
  setupFilesAfterEnv: ['reflect-metadata'],
};
