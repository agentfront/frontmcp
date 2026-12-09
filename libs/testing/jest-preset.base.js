/** What both @frontmcp/testing Jest presets share, so they cannot drift. */

module.exports = {
  testEnvironment: 'node',

  // Covers `.js` too: ESM-only deps ship `.js`, and un-ignoring them in `transformIgnorePatterns` needs a matching transform.
  transform: {
    '^.+\\.[tj]sx?$': [
      // The transform `frontmcp test` injects, resolved from here because @frontmcp/testing installs it
      require.resolve('@swc/jest'),
      {
        jsc: {
          target: 'es2022',
          parser: { syntax: 'typescript', tsx: true, decorators: true, dynamicImport: true },
          transform: { decoratorMetadata: true, legacyDecorator: true, react: { runtime: 'automatic' } },
          keepClassNames: true,
          externalHelpers: false,
          loose: true,
        },
        module: { type: 'es6' },
        sourceMaps: true,
        swcrc: false,
      },
    ],
  },

  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json', 'node'],

  // The SDK's ESM-only runtime deps: `jose` (auth), `entities` (`@frontmcp/uipack` sanitizer) and `@noble/*` (`@frontmcp/utils` crypto). Anchored on the last `node_modules/`, so a root, nested (`@frontmcp/uipack/node_modules/entities`) or pnpm (`.pnpm/…/node_modules/entities`) install is transformed.
  transformIgnorePatterns: [
    'node_modules[/\\\\](?!.*node_modules[/\\\\])(?!(jose|entities|@noble[/\\\\]hashes|@noble[/\\\\]ciphers)[/\\\\])',
  ],

  testPathIgnorePatterns: ['/node_modules/', '/dist/'],
};
