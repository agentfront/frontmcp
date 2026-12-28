/**
 * Component Module
 *
 * Polymorphic UI component loading — resolve npm packages,
 * local files, URLs, or inline functions into renderable HTML.
 *
 * @packageDocumentation
 */

// Types
export type {
  NpmSource,
  FileSource,
  ImportSource,
  FunctionSource,
  UISource,
  UIConfig,
  ComponentMeta,
  ResolvedComponent,
} from './types';

export { isNpmSource, isFileSource, isImportSource, isFunctionSource, FRONTMCP_META_KEY } from './types';

// Loader
export { resolveUISource, generateMountScript, compileFileSource } from './loader';
export type { CompiledFileSource } from './loader';
export type { CompiledWidget, CompiledWidgetLookup, FileSourceBuild } from './compiled-widgets';

// Transpiler
export { transpileReactSource, bundleFileSource, extractDefaultExportName } from './transpiler';
export type { BundleFileSourceOptions, WidgetSources } from './transpiler';

// Renderer
export { renderComponent } from './renderer';
