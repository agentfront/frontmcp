import { bundledPathOf, isNamedLikeSecret, LeftOutError, type ProjectFiles } from './project-files';

interface FileSource {
  file: string;
  exportName?: string;
}

interface WidgetBuild {
  inlineReact: boolean;
  hydrate: boolean;
  transformOnly: boolean;
}

/** A `{ file }` widget or `auth.ui` page, and each way it is built, as `listServerFiles()` of `@frontmcp/sdk` does. */
export interface NamedWidget {
  /** The tool or page that names it. */
  namedBy: string;
  source: FileSource;
  builds: Array<WidgetBuild & { key: string }>;
}

/** The files a widget is built from, each with its imports, by their paths from the working directory. */
type WidgetSources = Record<string, { imports: Array<{ path: string; original?: string; external?: boolean }> }>;

/** The part of the project's `@frontmcp/uipack` that compiles widgets. */
export interface WidgetCompiler {
  compileFileSource(
    source: FileSource,
    build: WidgetBuild,
  ): { component: { code?: string }; serverCode?: string; sources?: WidgetSources };
}

export interface CompiledWidget {
  file: string;
  build: WidgetBuild;
  component: { code?: string };
  serverCode?: string;
}

/** Why a widget is not bundled: its own code imports a file outside the project, or one named like a secret. */
function refusedImportOf(sources: WidgetSources, files: ProjectFiles): string | undefined {
  for (const [importer, { imports }] of Object.entries(sources)) {
    const importerNames = files.namesTo(importer);
    if (!importerNames || importerNames.includes('node_modules')) continue;
    for (const { path: imported, original = imported, external } of imports) {
      if (external) continue;
      const names = files.namesTo(imported);
      const refusal = `${importerNames.join('/')} imports ${original}, which is`;
      if (!names && /^[./]/.test(original)) return `${refusal} outside the project folder`;
      if (names && !names.includes('node_modules') && isNamedLikeSecret(names)) return `${refusal} named like a secret`;
    }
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
        const refusal = refusedImportOf(sources ?? {}, files);
        if (refusal) throw new Error(refusal);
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
