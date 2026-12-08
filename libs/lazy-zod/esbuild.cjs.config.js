// The esbuild options of the CommonJS build (build-cjs): `zod` is dist/zod.js (see esbuild.zod.js).
const { bundledZod } = require('./esbuild.zod');

module.exports = {
  minifyWhitespace: true,
  outExtension: { '.js': '.js' },
  external: ['zod', 'zod/*'],
  plugins: [bundledZod],
};
