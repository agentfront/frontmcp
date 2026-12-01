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
            '@vercel/kv', // Optional: lazy-required in vercel-kv-session.store.ts
            '@frontmcp/storage-sqlite', // Optional: lazy-required in session-store.factory
            'jose', // Used via dynamic require in token verification
          ],
        },
      ],
    },
    languageOptions: {
      parser: await import('jsonc-eslint-parser'),
    },
  },
];
