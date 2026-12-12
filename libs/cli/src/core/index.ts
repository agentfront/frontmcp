export { c, COLORS } from './colors';
export type { Command, ParsedArgs, DeploymentAdapter, RedisSetupOption, PackageManagerOption } from './args';
export { getSelfVersion } from './version';
// Loaded on call, so importing `frontmcp` for defineConfig does not load commander (ESM-only).
export const createProgram: typeof import('./program').createProgram = async (...args) =>
  (await import('./program.js')).createProgram(...args);
export { toParsedArgs } from './bridge';
export {
  REQUIRED_DECORATOR_FIELDS,
  RECOMMENDED_TSCONFIG,
  runInit,
  checkRequiredTsOptions,
  ensureRequiredTsOptions,
  deepMerge,
} from './tsconfig';
