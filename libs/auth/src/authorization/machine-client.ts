// A client acting for itself (`client_credentials`), as its token and the work it starts name it.
import { CLIENT_SUBJECT_NAMESPACE } from '../assertion-grants/assertion-grants.constants';

/** The claim of a client's own token that says what it authenticated with: {@link ClientProof}. */
export const CLIENT_PROOF_CLAIM = 'client_auth';

/** What a client authenticates with: a secret it shares with the server, or a key of its own. */
export type ClientProof = 'secret' | 'key';

/** The client behind a token of its own, kept with the work it starts. The work ends once the client changed. */
export interface MachineClientRef {
  clientId: string;
  /** What it authenticated with; none for a token of a version that did not say. */
  proof?: ClientProof;
  /** The scopes of its token. */
  scopes: string[];
  /** The apps of its token, on a server with `incrementalAuth`. */
  apps?: string[];
}

/** The proof of a registered `token_endpoint_auth_method`; undefined for a public client. */
export function clientProofOf(authMethod: string): ClientProof | undefined {
  if (authMethod === 'private_key_jwt') return 'key';
  return authMethod === 'client_secret_basic' || authMethod === 'client_secret_post' ? 'secret' : undefined;
}

/** The subject a client's own token has; no person signs in under one. */
export function clientSubjectOf(clientId: string): string {
  return `${CLIENT_SUBJECT_NAMESPACE}${clientId}`;
}

/** The client that the claims of a token name as its own subject; undefined for any other caller. */
export function machineClientOf(claims: Readonly<Record<string, unknown>>): MachineClientRef | undefined {
  const { sub, scope, authorized_apps: apps, [CLIENT_PROOF_CLAIM]: proof } = claims;
  if (typeof sub !== 'string' || !sub.startsWith(CLIENT_SUBJECT_NAMESPACE)) return undefined;
  return {
    clientId: sub.slice(CLIENT_SUBJECT_NAMESPACE.length),
    ...((proof === 'secret' || proof === 'key') && { proof }),
    scopes: typeof scope === 'string' ? scope.split(' ').filter(Boolean) : [],
    ...(Array.isArray(apps) && { apps: apps.filter((app) => typeof app === 'string') }),
  };
}
