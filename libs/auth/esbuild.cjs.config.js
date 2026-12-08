// The esbuild options of the CommonJS build (build-cjs), whose entries import the modules of ./schemas from that subpath.
const { schemasSubpath } = require('./esbuild.schemas-subpath');

module.exports = {
  minifyWhitespace: true,
  lineLimit: 200,
  outExtension: { '.js': '.js' },
  external: ['@frontmcp/lazy-zod', '@frontmcp/storage-sqlite', '@frontmcp/utils', 'jose', 'zod'],
  plugins: [schemasSubpath],
};
