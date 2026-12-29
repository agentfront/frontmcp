import * as path from 'path';

import { fileExists, writeFile } from '@frontmcp/utils';

import { c } from '../../../core/colors';
import { BootTimeoutError } from '../../skills/from-entry';
import type { ExtractedSchema } from '../exec/cli-runtime/schema-extractor';
import { locatedModules, readEmittedServer, type EmittedServer } from './emitted-server';
import { writeFilesModule } from './files-module';
import { BUNDLED_PROJECT_ROOT, ProjectFiles, type BundledSkillFile, type LeftOutFile } from './project-files';
import { compileWidgets, type CompiledWidget, type NamedWidget, type WidgetCompiler } from './widgets';

export { BUNDLED_FILES_MODULE } from './files-module';

/** A Worker may have 64 MiB uncompressed, of which the server's own code takes up to 20. */
const LARGE_BYTES = 40 * 1024 * 1024;

interface NamedSkill {
  skill: string;
  notServed: string[];
  error?: string;
  /** The URL its text comes from, when it did not answer. */
  unreachableUrl?: string;
}

/** The part of the project's `@frontmcp/sdk` that names a server's files. */
interface FilesSdk {
  readSkillFilesWith(reader?: ProjectFiles): void;
  listServerFiles(
    configOrClass: unknown,
    root: string,
    onSkill: (skill: string) => void,
  ): Promise<{ widgets: NamedWidget[]; skills: NamedSkill[] }>;
}

export interface BundledServerFiles {
  /** What the one boot of the server read besides its files, for the server manifest; or that it never ended. */
  booted: ExtractedSchema | BootTimeoutError;
  /** Whether the module with the files was written. */
  isBundled: boolean;
}

function warn(message: string): void {
  console.log(c('yellow', `[build] ${message}`));
}

function loadProjectPackages(cwd: string): { sdk: FilesSdk; uipack: WidgetCompiler } {
  const sdkPath = require.resolve('@frontmcp/sdk', { paths: [cwd, __dirname] });
  const sdk = require(sdkPath) as FilesSdk;
  if (typeof sdk.listServerFiles !== 'function') {
    throw new Error('the installed @frontmcp/sdk does not bundle files; upgrade it with the frontmcp package');
  }
  return { sdk, uipack: require(require.resolve('@frontmcp/uipack', { paths: [path.dirname(sdkPath)] })) };
}

function bytesOfWidget({ component, serverCode }: CompiledWidget): number {
  return Buffer.byteLength(component.code ?? '') + Buffer.byteLength(serverCode ?? '');
}

function bytesOfSkillFile(file: BundledSkillFile): number {
  return Buffer.byteLength('text' in file ? file.text : file.base64);
}

function inKilobytes(bytes: number): string {
  return `${(bytes / 1000).toFixed(1)} kB`;
}

function projectPath(file: string): string {
  return file.startsWith(`${BUNDLED_PROJECT_ROOT}/`) ? file.slice(BUNDLED_PROJECT_ROOT.length + 1) : file;
}

function kindOf({ build }: CompiledWidget): string {
  if (build.transformOnly) return 'auth.ui page';
  return `widget, React ${build.inlineReact ? 'in the page' : 'from the CDN'}${build.hydrate ? ', hydrated' : ''}`;
}

function reportBundled(widgets: ReadonlyMap<string, CompiledWidget>, skillFiles: ProjectFiles['skillFiles']): void {
  const bundled = [...widgets.values()].map((widget) => {
    return { label: `${projectPath(widget.file)} (${kindOf(widget)})`, bytes: bytesOfWidget(widget) };
  });
  for (const [file, content] of Object.entries(skillFiles)) {
    bundled.push({ label: `${projectPath(file)} (skill)`, bytes: bytesOfSkillFile(content) });
  }
  const totalBytes = bundled.reduce((total, { bytes }) => total + bytes, 0);
  console.log(`${c('cyan', '[build]')} bundled the files the server names, ${inKilobytes(totalBytes)}:`);
  for (const { label, bytes } of bundled) console.log(c('gray', `  ${label}: ${inKilobytes(bytes)}`));
  if (totalBytes > LARGE_BYTES) {
    warn(
      `the bundled files take ${inKilobytes(totalBytes)}, and Cloudflare refuses a Worker over 64 MiB, the server's own ` +
        'code included. `npx wrangler deploy --dry-run` prints the whole size as `Total Upload`.',
    );
  }
}

function reportLeftOut(leftOut: readonly LeftOutFile[], skills: readonly NamedSkill[]): void {
  for (const { path: file, reason, askedBy } of leftOut) {
    warn(`not bundled${askedBy ? ` for ${askedBy}` : ''}: ${projectPath(file)} ${reason}.`);
  }
  for (const { skill, notServed, error, unreachableUrl } of skills) {
    for (const file of notServed) {
      warn(`skill "${skill}" does not serve its file ${file}, as on Node: a link in it leaves the skill's folder.`);
    }
    if (unreachableUrl) {
      warn(
        `skill "${skill}" was not checked, and no file it names is bundled: its text comes from ${unreachableUrl}, which ` +
          'did not answer with it. Build again when it does.',
      );
    } else if (error) {
      const isTold = leftOut.some(({ path: file, reason }) => error === `${file} ${reason}`);
      warn(`skill "${skill}" cannot be read in the Worker${isTold ? '' : `: ${error}`}.`);
    }
  }
}

/** Bundles the files a compiled server names; undefined where its code names none or it did not boot. */
export async function bundleServerFiles(server: EmittedServer): Promise<BundledServerFiles | undefined> {
  let packages: ReturnType<typeof loadProjectPackages> | undefined;
  try {
    const modules = await locatedModules(server);
    if (!modules) return undefined;
    packages = loadProjectPackages(server.cwd);
    const { sdk, uipack } = packages;
    const files = await ProjectFiles.of(server.cwd);
    const modulesToBoot = path.sep === '\\' ? await locatedModules(server, 'C:') : modules;
    let named: Awaited<ReturnType<FilesSdk['listServerFiles']>> = { widgets: [], skills: [] };
    sdk.readSkillFilesWith(files);
    const schema = await readEmittedServer(server, modulesToBoot ?? modules, async (configOrClass) => {
      named = await sdk.listServerFiles(configOrClass, BUNDLED_PROJECT_ROOT, (skill) => {
        files.askedBy = `skill "${skill}"`;
      });
    });

    const widgets = await compileWidgets(named.widgets, files, uipack);
    reportLeftOut([...files.leftOut.values()], named.skills);
    const hasFiles = widgets.size > 0 || Object.keys(files.skillFiles).length > 0;
    // With every file left out, the module lets the Worker say so of a file it is asked for
    const isBundled = hasFiles || named.widgets.length > 0 || files.leftOut.size > 0;
    if (isBundled) {
      for (const [file, code] of modules) await writeFile(file, code);
      await writeFilesModule(server.outDir, widgets, files);
      if (hasFiles) reportBundled(widgets, files.skillFiles);
    }
    return { booted: schema, isBundled };
  } catch (error) {
    warn(
      `could not read which widget, page and skill files the server names (${error instanceof Error ? error.message : error}), ` +
        'so none is bundled: a widget or skill read from a file fails in this Worker, and a built-in page stands in ' +
        'for each `auth.ui` page. Build with what the server needs to boot.',
    );
    return error instanceof BootTimeoutError ? { booted: error, isBundled: false } : undefined;
  } finally {
    packages?.sdk.readSkillFilesWith();
  }
}

/** Names the files that only installed packages name: the server's own code names none, so its build read none. */
export async function reportPackageFiles(cwd: string, schema: ExtractedSchema): Promise<void> {
  const { fileWidgets, skillAssets } = schema;
  if (!fileWidgets) return;
  const files = await ProjectFiles.of(cwd);
  for (const { namedBy, source } of fileWidgets) {
    files.askedBy = namedBy;
    await files.leaveOutOfPackage(source.file);
  }
  for (const { skillName, baseDir, instructionFile, resourceDirs } of skillAssets) {
    files.askedBy = `skill "${skillName}"`;
    const skillMd = baseDir ? path.join(baseDir, 'SKILL.md') : undefined;
    const text = instructionFile ?? (skillMd && (await fileExists(skillMd)) ? skillMd : undefined);
    for (const file of [text, ...Object.values(resourceDirs ?? {})]) {
      if (file) await files.leaveOutOfPackage(file);
    }
  }
  reportLeftOut([...files.leftOut.values()], []);
}
