import * as path from 'path';

import { writeFile } from '@frontmcp/utils';

import { c } from '../../../core/colors';
import type { ExtractedSchema } from '../exec/cli-runtime/schema-extractor';
import { locatedModules, readEmittedServer, type EmittedServer } from './emitted-server';
import { writeFilesModule } from './files-module';
import { BUNDLED_PROJECT_ROOT, ProjectFiles, type LeftOutFile } from './project-files';
import { compileWidgets, type CompiledWidget, type NamedWidget, type WidgetCompiler } from './widgets';

export { BUNDLED_FILES_MODULE } from './files-module';

/** A Worker may have 64 MiB uncompressed, of which the server's own code takes up to 20. */
const LARGE_BYTES = 40 * 1024 * 1024;

/** The part of the project's `@frontmcp/sdk` that names a server's files. */
interface FilesSdk {
  listServerFiles(configOrClass: unknown, root: string): Promise<{ widgets: NamedWidget[] }>;
}

export interface BundledServerFiles {
  /** What the one boot of the server read besides its files, for the server manifest. */
  schema: ExtractedSchema;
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
    throw new Error('the installed @frontmcp/sdk does not bundle widgets; upgrade it with the frontmcp package');
  }
  return { sdk, uipack: require(require.resolve('@frontmcp/uipack', { paths: [path.dirname(sdkPath)] })) };
}

function bytesOfWidget({ component, serverCode }: CompiledWidget): number {
  return Buffer.byteLength(component.code ?? '') + Buffer.byteLength(serverCode ?? '');
}

function inKilobytes(bytes: number): string {
  return `${(bytes / 1000).toFixed(1)} kB`;
}

function projectPath(file: string): string {
  return file.startsWith(`${BUNDLED_PROJECT_ROOT}/`) ? file.slice(BUNDLED_PROJECT_ROOT.length + 1) : file;
}

function reportBundled(widgets: ReadonlyMap<string, CompiledWidget>): void {
  const bundled = [...widgets.values()].map((widget) => {
    const { file, build } = widget;
    const react = build.inlineReact ? 'React in the page' : 'React from the CDN';
    const label = `${projectPath(file)} (widget, ${react}${build.hydrate ? ', hydrated' : ''})`;
    return { label, bytes: bytesOfWidget(widget) };
  });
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

function reportLeftOut(leftOut: Iterable<LeftOutFile>): void {
  for (const { path: file, reason, askedBy } of leftOut) {
    warn(`not bundled for ${askedBy}: ${projectPath(file)} ${reason}.`);
  }
}

/** Bundles the widgets a compiled server names; undefined where its code names no file or it did not boot. */
export async function bundleServerFiles(server: EmittedServer): Promise<BundledServerFiles | undefined> {
  try {
    const modules = await locatedModules(server);
    if (!modules) return undefined;
    const { sdk, uipack } = loadProjectPackages(server.cwd);
    let named: NamedWidget[] = [];
    const schema = await readEmittedServer(server, modules, async (configOrClass) => {
      named = (await sdk.listServerFiles(configOrClass, BUNDLED_PROJECT_ROOT)).widgets;
    });

    const files = await ProjectFiles.of(server.cwd);
    const widgets = await compileWidgets(named, files, uipack);
    reportLeftOut(files.leftOut.values());
    const isBundled = widgets.size > 0;
    if (isBundled) {
      for (const [file, code] of modules) await writeFile(file, code);
      await writeFilesModule(server.outDir, widgets);
      reportBundled(widgets);
    }
    return { schema, isBundled };
  } catch (error) {
    warn(
      `could not read which widget files the server names (${error instanceof Error ? error.message : error}), so none is ` +
        'bundled: a widget read from a file fails in this Worker. Build with what the server needs to boot.',
    );
    return undefined;
  }
}
