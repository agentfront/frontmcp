import { bundledPathOf, LeftOutError, type ProjectFiles } from './project-files';

interface FileSource {
  file: string;
  exportName?: string;
}

interface WidgetBuild {
  inlineReact: boolean;
  hydrate: boolean;
  transformOnly: boolean;
  bundleOptions?: object;
}

/** A `{ file }` widget or `auth.ui` page, and each way it is built, as `listServerFiles()` of `@frontmcp/sdk` does. */
export interface NamedWidget {
  /** The tool or page that names it. */
  namedBy: string;
  source: FileSource;
  builds: Array<WidgetBuild & { key: string }>;
}

/** The part of the project's `@frontmcp/uipack` that compiles widgets. */
export interface WidgetCompiler {
  compileFileSource(
    source: FileSource,
    build: WidgetBuild,
  ): { component: { code?: string }; serverCode?: string; sources?: string[] };
}

export interface CompiledWidget {
  file: string;
  build: WidgetBuild;
  component: { code?: string };
  serverCode?: string;
}

/** The first file of a widget that may not be bundled, and why: whatever import led to it, where it is decides. */
async function refusedSourceOf(sources: readonly string[], files: ProjectFiles): Promise<string | undefined> {
  for (const source of sources) {
    const refusal = await files.refusalOf(source);
    if (refusal) return `takes in ${refusal}`;
  }
  return undefined;
}

/** Each widget or page once per way it is built, by the key the runtime looks it up with. */
export async function compileWidgets(
  widgets: readonly NamedWidget[],
  files: ProjectFiles,
  compiler: WidgetCompiler,
): Promise<Map<string, CompiledWidget>> {
  const compiled = new Map<string, CompiledWidget>();
  for (const { namedBy, source, builds } of widgets) {
    files.askedBy = namedBy;
    const file = bundledPathOf(source.file);
    try {
      const diskPath = await files.diskPathOf(source.file);
      for (const { key, ...build } of builds) {
        if (compiled.has(key)) continue;
        const { component, serverCode, sources } = compiler.compileFileSource({ ...source, file: diskPath }, build);
        const refusal = await refusedSourceOf(sources ?? [], files);
        if (refusal) throw files.leaveOut(file, refusal);
        compiled.set(key, { file, build, component, serverCode });
      }
    } catch (error) {
      if (error instanceof LeftOutError) continue;
      const { code, message } = error as NodeJS.ErrnoException;
      files.leaveOut(file, code === 'ENOENT' ? 'does not exist' : `could not be compiled: ${message}`);
    }
  }
  return compiled;
}
