import baseConfig from '../../eslint.config.mjs';

export default [
  ...baseConfig,
  {
    files: ['**/*.ts', '**/*.tsx'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [{ name: '@frontmcp/auth', message: 'Do not self-import. Use relative paths.' }],
          patterns: [{ group: ['@frontmcp/auth/*'], message: 'Do not self-import. Use relative paths.' }],
        },
      ],
    },
  },
  {
    files: ['**/*.json'],
    rules: {
      '@nx/dependency-checks': [
        'error',
        {
          ignoredFiles: [
            '{projectRoot}/eslint.config.{js,cjs,mjs,ts,cts,mts}',
            // The esbuild configs run at build time, so their imports aren't runtime dependencies.
            '{projectRoot}/esbuild.*.js',
          ],
          ignoredDependencies: [
            '@frontmcp/storage-sqlite', // Optional: lazy-required in session-store.factory
            'jose', // Used via dynamic require in token verification
            'ioredis', // Optional: @frontmcp/utils loads it for the Redis session store; its types are local (#1959)
            '@types/node', // Optional type-only peer: read by the published .d.ts, never imported at runtime (#1959)
          ],
        },
      ],
    },
    languageOptions: {
      parser: await import('jsonc-eslint-parser'),
    },
  },
];
