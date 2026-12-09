import { getEnv } from '@frontmcp/utils';

/**
 * A secret set in the environment, or undefined when it is unset, empty or only whitespace: `VAULT_SECRET=` in a
 * `.env` file or a deployment manifest sets nothing, and never stands in as an empty key.
 */
export function secretFromEnv(name: string): string | undefined {
  const value = getEnv(name);
  return value !== undefined && value.trim().length > 0 ? value : undefined;
}
