// Loaded with `node --require`: `@enclave-vm/core` is missing, as in a build whose bundler left it out.
const Module = require('node:module');

const MISSING = '@enclave-vm/core';
const missing = () => Object.assign(new Error(`Cannot find module '${MISSING}'`), { code: 'MODULE_NOT_FOUND' });

const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === MISSING) throw missing();
  return resolveFilename.call(this, request, ...rest);
};
Module.registerHooks({
  resolve(specifier, context, next) {
    if (specifier === MISSING) throw missing();
    return next(specifier, context);
  },
});
