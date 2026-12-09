import {
  secretFromEnv,
  type AuthProvidersVaultOptions,
  type CredentialChangeCaller,
  type CredentialChangeEvent,
  type CredentialUseEvent,
} from '@frontmcp/auth';
import { bytesToHex, hkdfSha256, hmacSha256, randomBytes } from '@frontmcp/utils';

import type { FrontMcpLogger } from '../../common/interfaces/logger.interface';
import type { CredentialChanges } from './credential-changes';

/** The message of every audit line; the line's second value is the record as JSON. */
export const CREDENTIAL_AUDIT_MESSAGE = 'credential.audit';

const AUDIT_KEY_INFO = new TextEncoder().encode('frontmcp-credential-audit-v1');

/** One `credential.audit` log line: what happened to whose credentials, never a credential value. */
export interface CredentialAuditRecord {
  type: CredentialChangeEvent['type'] | CredentialUseEvent['type'];
  providers: string[];
  /** The named connection of an event about one (#1678), as it is: a short label the server's tools name, not an id. */
  connection?: string;
  /** `failure` for a `factory-error`, `revoke-error` or `store-error`, `refused` for a `connect-refused`, else `success`. */
  outcome: 'success' | 'failure' | 'refused';
  reason?: string;
  errorId?: string;
  /** The issuer of the caller's subject (`principalIssuer`, else the token's), hashed unless `identifiers: 'clear'`. */
  issuer?: string;
  /** The caller's subject, hashed unless `identifiers: 'clear'`. */
  subject?: string;
  /** The session the server verified for the request, hashed unless `identifiers: 'clear'`. */
  sessionId?: string;
  tenant?: string;
  /** When it happened, as an ISO 8601 time. */
  at: string;
}

/**
 * The hash a `credential.audit` line logs for an issuer, subject or session id, so an operator who knows the vault
 * secret can find a user's lines: the first 32 hex characters of HMAC-SHA-256 under a key derived from `secret`.
 */
export function credentialAuditId(identifier: string, secret: string): string {
  return hashUnder(auditKeyOf(new TextEncoder().encode(secret)), identifier);
}

/** Log a `credential.audit` line at info level for each change and use `changes` reports (`audit`). */
export function auditCredentialEvents(
  changes: CredentialChanges,
  logger: FrontMcpLogger,
  vaultOptions: Pick<AuthProvidersVaultOptions, 'audit' | 'keys'>,
): void {
  const audit = vaultOptions.audit;
  if (!audit) return;
  const identifierOf = audit === true || audit.identifiers !== 'clear' ? hasherOf(vaultOptions) : (id: string) => id;
  const auditLogger = logger.child('CredentialAudit');
  const write = (event: CredentialChangeEvent | CredentialUseEvent) =>
    auditLogger.info(CREDENTIAL_AUDIT_MESSAGE, JSON.stringify(auditRecordOf(event, identifierOf)));
  changes.on(write);
  changes.onUse(write);
}

function auditRecordOf(
  event: CredentialChangeEvent | CredentialUseEvent,
  identifierOf: (id: string) => string,
): CredentialAuditRecord {
  const { reason, errorId } = event as Partial<CredentialUseEvent>;
  return {
    type: event.type,
    providers: event.providers,
    ...(event.connection !== undefined && { connection: event.connection }),
    outcome: auditOutcomeOf(event.type),
    ...(reason !== undefined && { reason }),
    ...(errorId !== undefined && { errorId }),
    ...callerFields(event.caller, identifierOf),
    at: new Date(event.at).toISOString(),
  };
}

function auditOutcomeOf(type: CredentialAuditRecord['type']): CredentialAuditRecord['outcome'] {
  if (type === 'factory-error' || type === 'revoke-error' || type === 'store-error') return 'failure';
  return type === 'connect-refused' ? 'refused' : 'success';
}

function callerFields(caller: CredentialChangeCaller, identifierOf: (id: string) => string) {
  const user = caller.user;
  const issuer = user?.principalIssuer ?? user?.issuer;
  return {
    ...(issuer !== undefined && { issuer: identifierOf(issuer) }),
    ...(user && { subject: identifierOf(user.sub) }),
    ...(caller.sessionId !== undefined && { sessionId: identifierOf(caller.sessionId) }),
    ...(user?.tenantId !== undefined && { tenant: user.tenantId }),
  };
}

function hasherOf(vaultOptions: Pick<AuthProvidersVaultOptions, 'keys'>): (id: string) => string {
  const secret = vaultOptions.keys?.[0]?.secret || secretFromEnv('VAULT_SECRET');
  const key = auditKeyOf(secret ? new TextEncoder().encode(secret) : randomBytes(32));
  return (identifier) => hashUnder(key, identifier);
}

function auditKeyOf(secret: Uint8Array): Uint8Array {
  return hkdfSha256(secret, new Uint8Array(0), AUDIT_KEY_INFO, 32);
}

function hashUnder(key: Uint8Array, identifier: string): string {
  return bytesToHex(hmacSha256(key, new TextEncoder().encode(identifier))).slice(0, 32);
}
