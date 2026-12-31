import { getEnv } from '#env';

/**
 * A secret set in the environment, or undefined when it is unset, empty or only whitespace: `VAULT_SECRET=` in a
 * `.env` file or a deployment manifest sets nothing, and never stands in as an empty key.
 *
 * The browser build finds one too in a page with a `process` of its own, which `getEnv()` does not read there.
 */
export function secretFromEnv(name: string): string | undefined {
  const { process: runtime } = globalThis as { process?: { env?: Record<string, unknown> } };
  const value = getEnv(name) ?? runtime?.env?.[name];
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}
