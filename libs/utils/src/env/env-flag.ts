/** The values that turn a boolean flag such as FRONTMCP_DEV or DEBUG on, the same on Node and in a browser: `1` or `true`. */
export function isEnvFlagOn(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}
