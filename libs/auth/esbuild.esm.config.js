// The esbuild options of the ES module build (build-esm), whose entries import the modules of ./schemas from that subpath.
const { schemasSubpath } = require('./esbuild.schemas-subpath');

module.exports = {
  minifyWhitespace: true,
  lineLimit: 200,
  outExtension: { '.js': '.mjs' },
  external: ['@frontmcp/lazy-zod', '@frontmcp/storage-sqlite', '@frontmcp/utils', 'jose', 'zod'],
  plugins: [schemasSubpath],
};
