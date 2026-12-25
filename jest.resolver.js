// The resolver of @nx/jest, which leaves `process.emit` as it is.
//
// It runs in Jest's own process, whose `process` Jest copies for each test file. An import that only TypeScript finds,
// such as './x.js' of a './x.ts', makes it load Nx, and Nx replaces `process.emit` with one that emits on that first
// `process` alone. In every later file of the same worker, `process.emit('SIGTERM')` would then reach no listener.
const resolve = require('@nx/jest/plugins/resolver');

module.exports = function resolveWithNx(path, options) {
  const { emit } = process;
  try {
    return resolve(path, options);
  } finally {
    if (process.emit !== emit) process.emit = emit;
  }
};
