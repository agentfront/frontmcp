import type { FileBundleOptions } from '../types/ui-config';
import type { FileSource, ResolvedComponent } from './types';

/** How a `.tsx` / `.jsx` FileSource is built: with React in the page, hydrated from server markup, or not bundled. */
export interface FileSourceBuild {
  inlineReact: boolean;
  hydrate: boolean;
  transformOnly: boolean;
  /** `ui.fileBundleOptions`. */
  bundleOptions?: FileBundleOptions;
}

/** A FileSource widget built before the server runs. */
export interface CompiledWidget {
  component: ResolvedComponent;
  /** `ui.hydrate`: the widget rendered to HTML on the server. */
  renderOnServer?: (props: Record<string, unknown>) => string;
}

/** Answers with the build of a widget, or throws when the bundle that runs does not hold it. */
export type CompiledWidgetLookup = (source: FileSource, build: FileSourceBuild) => CompiledWidget;

const COMPILED_WIDGETS = Symbol.for('frontmcp.compiledWidgets');

/** The lookup of a bundle that holds its widgets, as a Worker's does, which has neither their files nor esbuild. */
export function compiledWidgetLookup(): CompiledWidgetLookup | undefined {
  return (globalThis as typeof globalThis & { [COMPILED_WIDGETS]?: CompiledWidgetLookup })[COMPILED_WIDGETS];
}
