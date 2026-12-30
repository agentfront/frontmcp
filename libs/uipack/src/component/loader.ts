/**
 * Component Loader
 *
 * Resolves any UISource to a loadable component and generates
 * mount scripts for the browser.
 *
 * @packageDocumentation
 */

import { createEsmShResolver } from '../resolver/esm-sh.resolver';
import { getPackageName, parseImports } from '../resolver/import-parser';
import type { ImportResolver, ResolvedImport } from '../resolver/types';
import type { FileBundleOptions } from '../types/ui-config';
import { safeJsonForScript } from '../utils';
import { compiledWidgetLookup, type FileSourceBuild } from './compiled-widgets';
import { renderFileSourceOnServer, widgetProps } from './server-render';
import {
  bundleFileSource,
  bundleFileSourceForServer,
  extractDefaultExportName,
  transpileReactSource,
} from './transpiler';
import {
  FRONTMCP_META_KEY,
  isFileSource,
  isFunctionSource,
  isImportSource,
  isNpmSource,
  type ComponentMeta,
  type FileSource,
  type FunctionSource,
  type ImportSource,
  type NpmSource,
  type ResolvedComponent,
  type UISource,
} from './types';

const DEFAULT_META: ComponentMeta = {
  mcpAware: false,
  renderer: 'auto',
};

/**
 * Resolve a UISource to a loadable component.
 *
 * - npm: uses ImportResolver to get CDN URL
 * - file: reads file or resolves to served URL (inline mode defaults to true for small files)
 * - import: passes URL through directly
 * - function: executes with input/output, returns HTML string
 */
export function resolveUISource(
  source: UISource,
  options?: {
    resolver?: ImportResolver;
    input?: unknown;
    output?: unknown;
    /**
     * When true, FileSource `.tsx`/`.jsx` widgets are bundled with React
     * inlined (no esm.sh import map). Required for hosts that block external
     * script execution (Claude — see #454). Passes through to
     * `bundleFileSource({ bundleReact })`.
     */
    inlineReact?: boolean;
    /**
     * When true, FileSource `.tsx`/`.jsx` widgets are TRANSFORM-ONLY: the source
     * is transpiled with esbuild `transformSync` (single file, JSX → createElement)
     * and ALL imports — including `react`/`react-dom` — stay external bare
     * specifiers resolved by the import map. NO bundling, NO auto-injected mount
     * (the caller supplies a {@link ShellMountDescriptor} on the render side).
     *
     * This is the generic primitive a non-widget caller (e.g. an auth page) uses
     * to route a `.tsx` through `renderComponent`'s inline-module path without
     * pulling in the widget bundle + `McpBridgeProvider` mount. Mutually
     * exclusive with {@link inlineReact} (bundling). Default `false`.
     */
    transformOnly?: boolean;
    /**
     * `ui.hydrate`: a FileSource `.tsx`/`.jsx` widget is also rendered on the server with the call's
     * data (`serverHtml`), and its mount hydrates that markup.
     */
    hydrate?: boolean;
    /** `ui.fileBundleOptions`. */
    bundleOptions?: FileBundleOptions;
  },
): ResolvedComponent {
  // `inlineReact` (bundle React in) and `transformOnly` (single-file transform,
  // all deps external) are mutually exclusive build modes. Fail fast rather than
  // silently picking one, so an ambiguous config never ships.
  if (options?.inlineReact && options?.transformOnly) {
    throw new Error('resolveUISource: `inlineReact` and `transformOnly` are mutually exclusive — set at most one.');
  }

  const resolver = options?.resolver ?? createEsmShResolver();

  if (isNpmSource(source)) {
    return resolveNpmSource(source, resolver);
  }

  if (isImportSource(source)) {
    return resolveImportSource(source);
  }

  if (isFileSource(source)) {
    return resolveFileSource(source, {
      inlineReact: options?.inlineReact,
      transformOnly: options?.transformOnly,
      hydrate: options?.hydrate,
      bundleOptions: options?.bundleOptions,
      input: options?.input,
      output: options?.output,
    });
  }

  if (isFunctionSource(source)) {
    return resolveFunctionSource(source, options?.input, options?.output);
  }

  throw new Error('Unknown UISource type');
}

function resolveNpmSource(source: NpmSource, resolver: ImportResolver): ResolvedComponent {
  const specifier = source.version ? `${source.npm}@${source.version}` : source.npm;
  const pkgName = getPackageName(source.npm);

  const resolved: ResolvedImport | null = resolver.resolve(specifier);

  const url = resolved?.value ?? `https://esm.sh/${specifier}`;

  // Determine peer dependencies from package name
  const peerDeps: string[] = [];
  if (pkgName !== 'react' && pkgName !== 'react-dom') {
    // Most npm UI components need React
    peerDeps.push('react', 'react-dom');
  }

  return {
    mode: 'module',
    url,
    exportName: source.exportName ?? 'default',
    meta: { ...DEFAULT_META, renderer: 'react' },
    peerDependencies: peerDeps,
  };
}

function resolveImportSource(source: ImportSource): ResolvedComponent {
  return {
    mode: 'module',
    url: source.import,
    exportName: source.exportName ?? 'default',
    meta: { ...DEFAULT_META },
    peerDependencies: [],
  };
}

/** Output directory names whose widgets are usually missing because tsc doesn't copy them (#649). */
const BUILD_DIR_SEGMENTS = new Set(['dist', 'build', 'out']);

/**
 * ENOENT for an absolute widget path: name the path, say when it is read and
 * why a compiled tool may point at a file the build never produced, and name
 * the source widget when one exists at the matching path under `src/`.
 */
function missingWidgetError(filePath: string, cause: unknown): NodeJS.ErrnoException {
  const sourceWidget = findSourceWidget(filePath);
  const error: NodeJS.ErrnoException = new Error(
    `FileSource widget not found (ENOENT): no file at "${filePath}". ` +
      `The widget source is read from this path when the server starts, or when the tool is called if its widget is ` +
      `rendered for each call, so it has to exist where the compiled tool runs — ` +
      `a path built from \`__dirname\` or \`import.meta.url\` points into the build output once the tool is compiled. ` +
      `tsc does not copy \`*.widget.tsx\` / \`*.widget.jsx\` files into its output; \`frontmcp build\` does, ` +
      `and any other build needs a step that copies them next to the compiled tool.` +
      (sourceWidget
        ? ` The source widget exists at "${sourceWidget}" — copy it to "${filePath}", or build with \`frontmcp build\`.`
        : ''),
    { cause },
  );
  error.code = 'ENOENT';
  error.path = filePath;
  return error;
}

/**
 * For a path inside a build directory (`dist/`, `build/`, `out/`), the same file
 * under `src/` — directly (`dist/tools/x` → `src/tools/x`) or past a per-target
 * directory (`dist/node/x` → `src/x`) — or next to the build directory when tsc
 * compiles from the project root (`dist/x` → `x`), whichever exists first.
 */
function findSourceWidget(filePath: string): string | undefined {
  const path = require('path') as typeof import('path');
  const fs = require('fs') as typeof import('fs');
  const parts = filePath.split(path.sep);
  // The innermost build directory is the one the compiled tool ran from.
  for (let i = parts.length - 2; i >= 0; i--) {
    if (!BUILD_DIR_SEGMENTS.has(parts[i])) continue;
    const candidates = [[...parts.slice(0, i), 'src', ...parts.slice(i + 1)]];
    if (parts.length - i > 2) candidates.push([...parts.slice(0, i), 'src', ...parts.slice(i + 2)]);
    candidates.push([...parts.slice(0, i), ...parts.slice(i + 1)]);
    for (const candidate of candidates) {
      const candidatePath = candidate.join(path.sep);
      try {
        if (fs.existsSync(candidatePath)) return candidatePath;
      } catch {
        // existsSync unavailable — no suggestion.
      }
    }
    return undefined;
  }
  return undefined;
}

function resolveFileSource(
  source: FileSource,
  options: {
    inlineReact?: boolean;
    transformOnly?: boolean;
    hydrate?: boolean;
    bundleOptions?: FileBundleOptions;
    input?: unknown;
    output?: unknown;
  } = {},
): ResolvedComponent {
  const path = require('path') as typeof import('path');
  const ext = path.extname(source.file).toLowerCase();

  // React source files (.tsx/.jsx) — bundle (default) or transform-only.
  if (ext === '.tsx' || ext === '.jsx') {
    const build = {
      inlineReact: options.inlineReact === true,
      hydrate: options.hydrate === true,
      transformOnly: options.transformOnly === true,
      bundleOptions: options.bundleOptions,
    };
    const compiled = compiledWidgetLookup()?.(source, build);
    if (compiled) {
      const serverHtml = compiled.renderOnServer?.(widgetProps(options.input, options.output));
      return { ...compiled.component, serverHtml };
    }
    const fs = require('fs') as typeof import('fs');
    // NOTE: relative paths resolve against `process.cwd()`, NOT the tool file's
    // directory (issue #444). Anchor to the tool file by passing an absolute
    // path via `fileURLToPath(new URL('./widget.tsx', import.meta.url))`.
    const wasRelative = !path.isAbsolute(source.file);
    const filePath = wasRelative ? path.resolve(process.cwd(), source.file) : source.file;
    let rawSource: string;
    try {
      rawSource = fs.readFileSync(filePath, 'utf-8');
    } catch (err) {
      const isNotFound = (err as NodeJS.ErrnoException)?.code === 'ENOENT';
      if (isNotFound && wasRelative) {
        throw new Error(
          `FileSource widget "${source.file}" not found at "${filePath}". ` +
            `Relative paths are resolved against process.cwd() ("${process.cwd()}"), not the tool file's directory. ` +
            `To anchor the path to the tool file, pass an absolute path — e.g. ` +
            `\`{ file: fileURLToPath(new URL('./widget.tsx', import.meta.url)) }\` from \`node:url\` ` +
            `(see issue #444).`,
          { cause: err },
        );
      }
      if (isNotFound) throw missingWidgetError(filePath, err);
      throw err;
    }

    const componentName = componentNameOf(source, rawSource);

    if (build.transformOnly) return transformedComponent(source, filePath, rawSource, componentName);

    // Bundle: workspace deps resolved locally
    const bundle = bundleFileSource(rawSource, source.file, path.dirname(filePath), componentName, {
      bundleReact: build.inlineReact,
      hydrate: build.hydrate,
      bundleOptions: build.bundleOptions,
    });
    const component = bundledComponent(source, componentName, bundle, build.inlineReact);
    const serverHtml = build.hydrate
      ? renderFileSourceOnServer(filePath, rawSource, source.exportName, widgetProps(options.input, options.output))
      : undefined;
    return { ...component, serverHtml };
  }

  // Non-React file sources — existing behavior
  if (source.inline) {
    return {
      mode: 'inline',
      html: `<!-- File source: ${source.file} (inline mode - content to be resolved at build time) -->`,
      exportName: 'default',
      meta: { ...DEFAULT_META, renderer: 'html' },
      peerDependencies: [],
    };
  }

  return {
    mode: 'module',
    url: source.file,
    exportName: 'default',
    meta: { ...DEFAULT_META },
    peerDependencies: [],
  };
}

/**
 * TRANSFORM-ONLY path: single-file transpile, ALL imports stay external
 * (no bundling, no auto-mount). The renderer's inline-module path then
 * appends the caller-supplied mount tail. This is the generic primitive a
 * non-widget caller (e.g. auth pages) routes a `.tsx` through.
 */
function transformedComponent(
  source: FileSource,
  filePath: string,
  rawSource: string,
  componentName: string,
): ResolvedComponent {
  const path = require('path') as typeof import('path');
  const code = transpileReactSource(rawSource, path.basename(filePath));
  const parsed = parseImports(code);
  return {
    mode: 'module',
    code,
    imports: [...new Set(parsed.externalImports.map((i) => i.specifier))],
    exportName: componentName,
    meta: { mcpAware: true, renderer: 'react' },
    peerDependencies: source.peerDependencies || ['react', 'react-dom'],
    bundled: false,
  };
}

/** The bundled widget; React stays an external import, loaded from the CDN, unless it was bundled in (#454). */
function bundledComponent(
  source: FileSource,
  componentName: string,
  bundle: ReturnType<typeof bundleFileSource>,
  hasReact: boolean | undefined,
): ResolvedComponent {
  // With React bundled in, nothing is left to import
  const externalImports = hasReact ? [] : parseImports(bundle.code).externalImports;

  return {
    mode: 'module',
    code: bundle.code,
    imports: [...new Set(externalImports.map((i) => i.specifier))],
    exportName: componentName,
    meta: { mcpAware: true, renderer: 'react' },
    peerDependencies: source.peerDependencies || ['react', 'react-dom'],
    bundled: true,
  };
}

/** A `.tsx` / `.jsx` FileSource widget built before the server runs. */
export interface CompiledFileSource {
  component: ResolvedComponent;
  /** `ui.hydrate`: a CommonJS module whose `render(props)` gives the widget's server markup. */
  serverCode?: string;
  /** The absolute paths of the files that both are built from. */
  sources?: string[];
}

/** Build a FileSource at an absolute path as `resolveUISource` builds it for a call. */
export function compileFileSource(source: FileSource, build: FileSourceBuild): CompiledFileSource {
  const { inlineReact, hydrate, transformOnly, bundleOptions } = build;
  const fs = require('fs') as typeof import('fs');
  const path = require('path') as typeof import('path');
  const rawSource = fs.readFileSync(source.file, 'utf-8');
  const componentName = componentNameOf(source, rawSource);
  if (transformOnly) return { component: transformedComponent(source, source.file, rawSource, componentName) };
  const bundle = bundleFileSource(rawSource, source.file, path.dirname(source.file), componentName, {
    bundleReact: inlineReact,
    hydrate,
    shipped: true,
    bundleOptions,
  });
  const server = hydrate ? bundleFileSourceForServer(source.file, source.exportName, true) : undefined;
  return {
    component: bundledComponent(source, componentName, bundle, inlineReact),
    serverCode: server?.code,
    sources: [...new Set([...(bundle.sources ?? []), ...(server?.sources ?? [])])],
  };
}

/** The component's name, from the raw source: a transform or bundle changes its structure. */
function componentNameOf(source: FileSource, rawSource: string): string {
  return source.exportName || extractDefaultExportName(rawSource) || 'Component';
}

function resolveFunctionSource(source: FunctionSource, input: unknown, output: unknown): ResolvedComponent {
  const html = source(input, output);
  return {
    mode: 'inline',
    html,
    exportName: 'default',
    meta: { mcpAware: false, renderer: 'html' },
    peerDependencies: [],
  };
}

/**
 * Generate a mount script for module-based components.
 *
 * For non-MCP-aware components: passes output as props.
 * For MCP-aware components: component reads bridge globals internally.
 */
export function generateMountScript(resolved: ResolvedComponent, propsMapping?: Record<string, string>): string {
  if (resolved.mode !== 'module' || !resolved.url) {
    return '';
  }

  const componentImport =
    resolved.exportName === 'default'
      ? `import Component from '${resolved.url}';`
      : `import { ${resolved.exportName} as Component } from '${resolved.url}';`;

  if (resolved.meta.mcpAware) {
    // MCP-aware: component reads bridge internally
    return `${componentImport}
import React from 'react';
import { createRoot } from 'react-dom/client';
createRoot(document.getElementById('root'))
  .render(React.createElement(Component));`;
  }

  // Non-MCP-aware: pass props directly
  const propsCode = propsMapping ? generateMappedPropsCode(propsMapping) : 'window.__mcpToolOutput';

  return `${componentImport}
import React from 'react';
import { createRoot } from 'react-dom/client';
const output = window.__mcpToolOutput || {};
const props = ${propsCode};
createRoot(document.getElementById('root'))
  .render(React.createElement(Component, props));`;
}

/**
 * Generate JavaScript code that extracts mapped props from the output object.
 */
function generateMappedPropsCode(mapping: Record<string, string>): string {
  const entries = Object.entries(mapping)
    .map(([prop, path]) => {
      const accessPath = path
        .split('.')
        .map((part) => `[${safeJsonForScript(part)}]`)
        .join('');
      return `${safeJsonForScript(prop)}: output${accessPath}`;
    })
    .join(', ');

  return `({ ${entries} })`;
}

/**
 * Well-known export for metadata auto-detection.
 */
export { FRONTMCP_META_KEY };
