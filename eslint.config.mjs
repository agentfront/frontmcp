import nx from '@nx/eslint-plugin';
import regexp from 'eslint-plugin-regexp';

export default [
  ...nx.configs['flat/base'],
  ...nx.configs['flat/typescript'],
  ...nx.configs['flat/javascript'],
  {
    ignores: [
      '**/dist',
      '**/*.d.ts',
      '**/*.d.ts.map',
      '**/fixture/libs',
      'apps/e2e/**',
      '**/*.spec.ts',
      '**/*.spec.tsx',
      '**/*.test.ts',
      '**/*.test.tsx',
      '**/*.e2e.spec.ts',
      '**/*.perf.spec.ts',
      '**/*.pw.spec.ts',
      '**/__tests__/**',
      '**/__test-utils__/**',
      '**/jest.config.ts',
      '**/jest.config.js',
      // The private security tests (git submodule): linted in their own repository
      'security-tests/**',
    ],
  },
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx'],
    rules: {
      // Newly added to eslint:recommended in ESLint 10; surfaced as warnings here so
      // the upgrade lands without bundling a repo-wide error-cause/dead-store cleanup.
      'preserve-caught-error': 'warn',
      'no-useless-assignment': 'warn',
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-empty-function': 'off', // Many lifecycle hooks and abstract methods are intentionally empty
      '@typescript-eslint/no-empty-interface': 'off', // Used for module augmentation and marker interfaces
      '@typescript-eslint/no-empty-object-type': 'warn',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
      '@typescript-eslint/consistent-type-imports': [
        'warn',
        {
          prefer: 'type-imports',
          fixStyle: 'inline-type-imports',
          disallowTypeAnnotations: false,
        },
      ],
      '@nx/enforce-module-boundaries': [
        'error',
        {
          enforceBuildableLibDependency: true,
          allow: [
            '^.*/eslint(\\.base)?\\.config\\.[cm]?[jt]s$',
            '@frontmcp/sdk',
            '@frontmcp/auth',
            '@frontmcp/utils',
            '@frontmcp/uipack',
            '@frontmcp/uipack/*',
            '@frontmcp/protocol',
            '@frontmcp/protocol/client',
            '@frontmcp/testing',
            '@frontmcp/observability',
            '@frontmcp/host-express',
            '@frontmcp/nestjs',
            '^#(mcp-.+|crypto-.+|async-.+|event-.+|langchain-.+|sse-.+|express-.+|server-.+|shared-server|node-vm-enclave|stdio-.+|env|runtime-context|path|client|import-computed|js-yaml|semver|uipack-render|protocol-client|observability)$',
          ],
          depConstraints: [
            {
              sourceTag: '*',
              onlyDependOnLibsWithTags: ['*'],
            },
          ],
        },
      ],
    },
  },
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.cts', '**/*.mts', '**/*.js', '**/*.jsx', '**/*.cjs', '**/*.mjs'],
    // Override or add rules here
    rules: {
      '@typescript-eslint/no-unsafe-function-type': 'off',
    },
  },
  {
    // Regular expressions must run in linear time. A disable needs a reason
    // (why the input is bounded or trusted); see "Regular expressions" in CLAUDE.md.
    files: ['**/*.ts', '**/*.tsx', '**/*.cts', '**/*.mts', '**/*.js', '**/*.jsx', '**/*.cjs', '**/*.mjs'],
    plugins: { regexp },
    rules: {
      'regexp/no-super-linear-backtracking': 'error',
      'regexp/no-super-linear-move': 'error',
    },
  },
  {
    // Relax rules for test files
    files: [
      '**/*.test.ts',
      '**/*.spec.ts',
      '**/*.e2e.ts',
      '**/*.e2e.spec.ts',
      '**/e2e/**/*.ts',
      '**/__tests__/**/*.ts',
      '**/__test-utils__/**/*.ts',
      '**/fixtures/**/*.ts',
      '**/mocks/**/*.ts',
      '**/*.mock.ts',
    ],
    rules: {
      '@typescript-eslint/no-empty-function': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
      'no-unused-private-class-members': 'off',
    },
  },
  {
    // The example of a package imports it by its published name, as its users do
    files: ['**/examples/**/*.ts'],
    rules: {
      '@nx/enforce-module-boundaries': 'off',
    },
  },
  {
    // No folder before `**`: a project with its own config file matches these against its own folder
    files: ['**/*.ts', '**/*.tsx'],
    ignores: ['apps/**', 'scripts/**', '**/e2e/**', '**/__tests__/**', '**/__test-utils__/**', '**/*.spec.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "Property[key.name='redirect'] > Literal[value='error']",
          message: 'Use fetchWithoutRedirect() from @frontmcp/utils for a request that must not be redirected.',
        },
        {
          selector:
            ":matches(NewExpression[callee.name='OpenAPIToolGenerator'], CallExpression[callee.object.name='OpenAPIToolGenerator'])",
          message:
            'Load an OpenAPI document with @frontmcp/adapter-openapi/document-loader, which has the defaults of every load.',
        },
      ],
    },
  },
  {
    // Block direct imports of @frontmcp/protocol in consumer code
    files: ['apps/**/*.ts', 'apps/**/*.tsx'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@frontmcp/protocol',
              message:
                '@frontmcp/protocol is internal. Import MCP types from @frontmcp/sdk. ' +
                'For raw MCP Client in tests, use McpClient from @frontmcp/testing.',
            },
          ],
          patterns: [
            {
              group: ['@frontmcp/protocol/*'],
              message:
                '@frontmcp/protocol is internal. Import MCP types from @frontmcp/sdk. ' +
                'For raw MCP Client in tests, use McpClient from @frontmcp/testing.',
            },
          ],
        },
      ],
    },
  },
  {
    // Allow `any` in .d.ts declaration files for compatibility with external libraries (React, Handlebars, etc.)
    files: ['**/*.d.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
];
