import type { Token } from '@frontmcp/di';

import type { CredentialChanges } from './credential-changes';

/** The server's {@link CredentialChanges}, on a server with `authProvidersVault`: `this.get(CREDENTIAL_CHANGES).on(listener)`. */
export const CREDENTIAL_CHANGES = Symbol.for('frontmcp:CREDENTIAL_CHANGES') as Token<CredentialChanges>;
