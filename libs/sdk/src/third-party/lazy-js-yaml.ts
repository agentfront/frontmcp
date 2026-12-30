// The `require` variant of `#js-yaml`: js-yaml loads the first time one of its functions is read.
Object.defineProperties(exports, {
  CORE_SCHEMA: { enumerable: true, get: () => require('js-yaml').CORE_SCHEMA },
  dump: { enumerable: true, get: () => require('js-yaml').dump },
  load: { enumerable: true, get: () => require('js-yaml').load },
  types: { enumerable: true, get: () => require('js-yaml').types },
});
