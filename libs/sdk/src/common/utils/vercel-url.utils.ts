/**
 * The address Vercel says a production deployment has: its shortest custom domain, else the project's `vercel.app` one.
 * Known when nothing configures an address, but not pinned: a project may have more domains than this one.
 */
export function getVercelProductionUrl(): string | undefined {
  const env = typeof process === 'undefined' ? undefined : process.env;
  if (env?.['VERCEL'] !== '1' || env['VERCEL_ENV'] !== 'production') return undefined;
  const host = env['VERCEL_PROJECT_PRODUCTION_URL']?.trim().toLowerCase() ?? '';
  const url = `https://${host}`;
  return /^[a-z0-9.-]+$/.test(host) && URL.parse(url)?.hostname === host ? url : undefined;
}
