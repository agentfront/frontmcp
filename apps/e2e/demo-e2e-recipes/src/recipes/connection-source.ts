import type { CredentialSource } from '@frontmcp/auth';

/**
 * Where OAuth connections live: a connection platform (Nango, Paragon, ...) or your own token store, which runs the
 * OAuth flow and refreshes tokens. Replace `connectionTokenOf` with its client; this demo keeps none.
 */
export async function connectionTokenOf(_provider: string, _userSub: string): Promise<string | undefined> {
  return undefined;
}

/** `authProvidersVault.source`: the vault asks it for a user's token before the provider's factory. */
export const connectionSource: CredentialSource = {
  get: async ({ provider, user }) => {
    const token = user ? await connectionTokenOf(provider, user.sub) : undefined;
    return token ? { type: 'bearer', token } : null;
  },
};
