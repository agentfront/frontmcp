import { getEnv } from '#env';

/**
 * A secret set in the environment, or undefined when it is unset, empty or only whitespace: `VAULT_SECRET=` in a
 * `.env` file or a deployment manifest sets nothing, and never stands in as an empty key.
 *
 * The browser build finds one too where the runtime has a `process.env`, as Vercel's edge runtime does. `getEnv()` does
 * not there: it also decides which store a server opens.
 */
export function secretFromEnv(name: string): string | undefined {
  const { process: runtime } = globalThis as { process?: { env?: Record<string, unknown> } };
  const value = getEnv(name) ?? runtime?.env?.[name];
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}
