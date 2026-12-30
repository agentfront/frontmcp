/**
 * The address Vercel says a production deployment has: its shortest custom domain, else the project's `vercel.app` one.
 * Known when nothing configures an address, but not pinned: a project may have more domains than this one.
 */
export function getVercelProductionUrl(): string | undefined {
  const env = typeof process === 'undefined' ? undefined : process.env;
  const host = env?.['VERCEL_ENV'] === 'production' ? env['VERCEL_PROJECT_PRODUCTION_URL']?.trim() : undefined;
  return host ? `https://${host}` : undefined;
}
