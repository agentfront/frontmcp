/** ESM-only packages a FrontMCP project loads (jose for auth, entities for the uipack sanitizer), which Jest must transform. */
const ESM_ONLY_PACKAGES = ['jose', 'entities'];

/**
 * The `transformIgnorePatterns` value of every generated `jest.config.cjs`, as a JS array literal.
 * It matches only at the last `node_modules/` of a path, so root, nested and pnpm installs are transformed.
 */
export function jestTransformIgnorePatterns(): string {
  return JSON.stringify([`node_modules[/\\\\](?!.*node_modules[/\\\\])(?!(${ESM_ONLY_PACKAGES.join('|')})[/\\\\])`]);
}
