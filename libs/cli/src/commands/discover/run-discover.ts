import * as path from 'path';

import { resolveConfig } from '../../config/frontmcp-config.resolve';
import type { FrontMcpConfigParsed } from '../../config/frontmcp-config.schema';
import { c } from '../../core/colors';
import { syncDiscovered } from './discover';

/** Regenerate the discovered file when the config sets `discover`; a no-op otherwise. Used by dev, build and test. */
export async function syncDiscoveredForConfig(
  projectRoot: string,
  config: Pick<FrontMcpConfigParsed, 'discover'> | undefined,
): Promise<void> {
  if (!config?.discover) return;
  const { outFile, changed, files } = await syncDiscovered(projectRoot, config.discover);
  if (!changed) return;
  const count = files.tools.length + files.resources.length + files.prompts.length;
  console.log(c('gray', `[discover] ${path.relative(projectRoot, outFile)}: ${count} entries`));
}

export async function runDiscover(options: { check?: boolean; configPath?: string }): Promise<void> {
  const resolved = await resolveConfig({ cwd: process.cwd(), mode: 'dev', configPath: options.configPath });
  const discover = resolved.config?.discover;
  if (!discover) {
    throw new Error('frontmcp discover needs `discover` in frontmcp.config: `discover: true` or its folders.');
  }
  const projectRoot = resolved.configDir ?? process.cwd();
  const { outFile, changed, files } = await syncDiscovered(projectRoot, discover, { check: options.check });
  const where = path.relative(process.cwd(), outFile);
  if (options.check && changed) {
    console.error(c('red', `${where} is out of date: run frontmcp discover`));
    process.exitCode = 1;
    return;
  }
  const count = files.tools.length + files.resources.length + files.prompts.length;
  console.log(
    `${where}: ${files.tools.length} tools, ${files.resources.length} resources, ${files.prompts.length} prompts (${count} files)`,
  );
}
