import type { ExecutorContext } from '../executor-context.js';
import { runFrontmcp, toAbsolute } from '../frontmcp-cli.js';
import type { BuildExecutorSchema } from './schema.js';

export default async function buildExecutor(
  options: BuildExecutorSchema,
  context: ExecutorContext,
): Promise<{ success: boolean }> {
  if (options.adapter !== undefined) {
    console.error('The adapter option is removed (BC2-188): rename it to target in project.json.');
    return { success: false };
  }
  const args: string[] = ['build'];
  if (options.target) args.push('--target', options.target);
  if (options.entry) args.push('--entry', toAbsolute(context, options.entry));
  if (options.outputPath) args.push('--out-dir', toAbsolute(context, options.outputPath));
  return runFrontmcp(context, args);
}
