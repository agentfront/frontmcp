// Preloaded: the SDK's HTTP peers resolve as missing; raw-body and content-type for the SDK's own files only (pnpm).
const Module = require('node:module');

const ABSENT = new Set(['express', 'cors', 'body-parser', '@frontmcp/host-express']);
const ABSENT_FOR_SDK = new Set(['raw-body', 'content-type']);
const SDK_FILE = /[\\/](libs[\\/]sdk[\\/]dist|node_modules[\\/]@frontmcp[\\/]sdk)[\\/]/;

const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
  const name = request.startsWith('@') ? request.split('/').slice(0, 2).join('/') : request.split('/')[0];
  if (ABSENT.has(name) || (ABSENT_FOR_SDK.has(name) && SDK_FILE.test(parent?.filename ?? ''))) {
    throw Object.assign(new Error(`Cannot find module '${request}'`), { code: 'MODULE_NOT_FOUND' });
  }
  return resolveFilename.call(this, request, parent, ...rest);
};
