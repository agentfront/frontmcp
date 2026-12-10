// The `require` variant of `#js-yaml`: js-yaml loads the first time one of its exports is read.
const lazyExport = (name: string): PropertyDescriptor => ({ enumerable: true, get: () => require('js-yaml')[name] });

Object.defineProperties(exports, {
  CORE_SCHEMA: lazyExport('CORE_SCHEMA'),
  binaryTag: lazyExport('binaryTag'),
  dump: lazyExport('dump'),
  loadAll: lazyExport('loadAll'),
  mergeTag: lazyExport('mergeTag'),
  omapTag: lazyExport('omapTag'),
  pairsTag: lazyExport('pairsTag'),
  timestampTag: lazyExport('timestampTag'),
  YAMLException: lazyExport('YAMLException'),
});
