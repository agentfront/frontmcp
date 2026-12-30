/**
 * Shared Jest E2E coverage configuration preset
 * Used by all E2E tests for consistent coverage collection across core libraries
 *
 * Note: SDK's index.ts is intentionally NOT excluded as it contains executable code
 * (import 'reflect-metadata', FlowHooksOf() calls, etc.)
 */
module.exports = {
  // Exit once the run ends, as the @nx/jest:jest executor did, rather than wait on handles a suite leaves open.
  forceExit: true,
  coverageReporters: ['json'],
  collectCoverageFrom: [
    '<rootDir>/../../../libs/sdk/src/**/*.ts',
    '<rootDir>/../../../adapters/adapter-openapi/src/**/*.ts',
    '<rootDir>/../../../libs/adapters/src/**/*.ts',
    '<rootDir>/../../../libs/skill-bundles/src/**/*.ts',
    '<rootDir>/../../../libs/plugins/src/**/*.ts',
    '<rootDir>/../../../libs/auth/src/**/*.ts',
    '<rootDir>/../../../libs/cli/src/**/*.ts',
    '<rootDir>/../../../libs/utils/src/**/*.ts',
    '<rootDir>/../../../libs/di/src/**/*.ts',
    '<rootDir>/../../../libs/storage-sqlite/src/**/*.ts',
    '<rootDir>/../../../libs/testing/src/**/*.ts',
    '<rootDir>/../../../libs/ui/src/**/*.ts',
    '<rootDir>/../../../libs/uipack/src/**/*.ts',
    '<rootDir>/../../../libs/nx-plugin/src/**/*.ts',
    '!**/*.test.ts',
    '!**/*.spec.ts',
    '!**/*.d.ts',
    // Exclude barrel exports that only re-export, but keep SDK's index.ts (has executable code)
    '!<rootDir>/../../../libs/adapters/src/index.ts',
    '!<rootDir>/../../../libs/plugins/src/index.ts',
  ],
};
