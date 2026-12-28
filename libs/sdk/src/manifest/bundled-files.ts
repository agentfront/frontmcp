import type { CompiledWidget, CompiledWidgetLookup, FileSource, FileSourceBuild } from '@frontmcp/uipack';

/** The files a server names, in the bundle of a runtime without a file system. Every path starts with `root`. */
export interface BundledFiles {
  /** The folder that stands for the project's. */
  root: string;
  /** By {@link bundledWidgetKey}. */
  widgets: Record<string, CompiledWidget>;
}

/** `path` without `.` and `..`, below `root` when it is relative. */
export function bundledPath(root: string, path: string): string {
  const segments: string[] = [];
  for (const segment of (path.startsWith('/') ? path : `${root}/${path}`).split('/')) {
    if (segment === '..') segments.pop();
    else if (segment !== '' && segment !== '.') segments.push(segment);
  }
  return `/${segments.join('/')}`;
}

/** The one key of a widget's build, for the build that compiles it and the runtime that looks it up. */
export function bundledWidgetKey(root: string, source: FileSource, { inlineReact, hydrate }: FileSourceBuild): string {
  return JSON.stringify([bundledPath(root, source.file), source.exportName ?? 'default', inlineReact, hydrate]);
}

function widgetLookup({ root, widgets }: BundledFiles): CompiledWidgetLookup {
  const compiled = new Map(Object.entries(widgets));
  return (source, build) => {
    const widget = compiled.get(bundledWidgetKey(root, source, build));
    if (widget) return widget;
    throw new Error(
      `The FileSource widget "${source.file}" is not in this bundle. \`frontmcp build\` compiles the widgets of the ` +
        'tools the server registers while it builds, and its output names each one it left out and why.',
    );
  };
}

const COMPILED_WIDGETS = Symbol.for('frontmcp.compiledWidgets');

/** @internal Called by the module that `frontmcp build --target cloudflare` writes, before the server is imported. */
export function registerBundledFiles(bundle: BundledFiles): void {
  Object.assign(globalThis, { [COMPILED_WIDGETS]: widgetLookup(bundle) });
}
