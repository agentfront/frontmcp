import baseConfig from '../../eslint.config.mjs';

export default [
  ...baseConfig,
  {
    files: ['**/*.json'],
    rules: {
      '@nx/dependency-checks': [
        'error',
        {
          ignoredFiles: [
            '{projectRoot}/eslint.config.{js,cjs,mjs,ts,cts,mts}',
            // Test helpers and the example aren't built (tsconfig.lib.json excludes them), so their imports aren't
            // runtime dependencies.
            '{projectRoot}/src/**/__tests__/**',
            '{projectRoot}/examples/**',
          ],
        },
      ],
    },
    languageOptions: {
      parser: await import('jsonc-eslint-parser'),
    },
  },
  {
    files: ['**/*.ts', '**/*.tsx'],
    // The example imports the adapter by its published name, as its users do
    ignores: ['**/examples/**'],
    rules: {
      // Allow mcp-from-openapi imports despite being mocked in tests
      '@nx/enforce-module-boundaries': ['error', { allow: ['mcp-from-openapi'] }],
      // Block self-referencing package import
      'no-restricted-imports': [
        'error',
        {
          paths: [{ name: '@frontmcp/adapter-openapi', message: 'Do not self-import. Use relative paths.' }],
          patterns: [{ group: ['@frontmcp/adapter-openapi/*'], message: 'Do not self-import. Use relative paths.' }],
        },
      ],
    },
  },
  {
    ignores: ['**/out-tsc', '**/__tests__'],
  },
];
