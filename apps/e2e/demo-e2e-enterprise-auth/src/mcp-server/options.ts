import { readFile } from 'node:fs/promises';

import { importJWK, SignJWT, type JWK } from 'jose';

import { App, type AuthOptionsInput } from '@frontmcp/sdk';

import { ChatApp } from './chat.app';
import { GuardApp } from './guard.app';

/**
 * What a test sets for its MCP server.
 * - AUTH_OPTIONS (JSON) holds the test's part of `auth`: the clients, the assertion grants and where tokens are kept;
 *   with a `mode`, it is all of `auth`.
 * - REMOTE_APP (JSON, `{ url, ...options }`) makes it a gateway: the tools of that MCP server are there as
 *   `remote.<tool>`.
 * - REMOTE_SIGNER (JSON, `{ key, claims }`) signs the gateway's client assertions with a private JWK in a function of the
 *   server's own, as a key management service does; `claims` replace those it was asked for.
 * - SUBJECT_TOKEN_FILE names a file with the ID token that proves the caller's sign-in for `remoteAuth.subjectToken`;
 *   an empty file proves none.
 * - GUARD_TOOLS adds an app whose plugin refuses the calls of every other app's tools.
 * - SAML_PEOPLE (JSON) gives this server's user for the NameID an ID-JAG carries, as
 *   `{ "<NameID>|<SPNameQualifier>": "<sub>" }`.
 */
type TestSettings = Record<string, string | undefined>;

/** The part of an asserted person that names them in SAML. */
interface SamlPerson {
  samlSubject?: { nameId: string; spNameQualifier?: string };
}

/** What a gateway asks its signer for. */
interface AssertionRequest {
  issuer: string;
  clientId: string;
  issuedAt: number;
  expiresAt: number;
  jwtId: string;
}

/** A server with its own authorization server for machines and people, unless the test brings another `mode`. */
export function authFrom(settings: TestSettings, issuer?: string): AuthOptionsInput {
  const testOptions = JSON.parse(settings['AUTH_OPTIONS'] ?? '{}') as { mode?: string; assertionGrants?: object };
  if (testOptions.mode !== undefined) return testOptions as AuthOptionsInput;
  return {
    mode: 'local',
    ...(issuer !== undefined && { local: { issuer } }),
    allowedScopes: ['chat.read', 'chat.write'],
    clientCredentials: true,
    tenant: 'tenant',
    // Machines and most people here have no tenant
    tenantRequired: false,
    login: { fields: { username: { type: 'text', label: 'Username', required: true } } },
    authenticate: async (input: { fields: Record<string, string> }) => ({ ok: true, sub: input.fields['username'] }),
    ...testOptions,
    ...samlGrants(settings, testOptions.assertionGrants),
  } as AuthOptionsInput;
}

export function appsFrom(settings: TestSettings) {
  const remoteApp = JSON.parse(settings['REMOTE_APP'] ?? 'null') as { url: string; remoteAuth?: object } | null;
  if (!remoteApp) return [ChatApp];
  const remoteAuth = { ...remoteApp.remoteAuth, ...signerFrom(settings), ...proofFrom(settings) } as { mode: 'oauth' };
  const remote = App.remote(remoteApp.url, { name: 'remote', namespace: 'remote', ...remoteApp, remoteAuth });
  return settings['GUARD_TOOLS'] ? [ChatApp, GuardApp, remote] : [ChatApp, remote];
}

function signerFrom(settings: TestSettings) {
  if (settings['REMOTE_SIGNER'] === undefined) return {};
  const { key, claims } = JSON.parse(settings['REMOTE_SIGNER']) as { key: JWK & { alg: string }; claims?: object };
  const signClientAssertion = async ({ issuer, clientId, issuedAt, expiresAt, jwtId }: AssertionRequest) => {
    const asked = { iss: clientId, sub: clientId, aud: issuer, iat: issuedAt, exp: expiresAt, jti: jwtId };
    return new SignJWT({ ...asked, ...claims })
      .setProtectedHeader({ alg: key.alg, kid: key.kid, typ: 'client-authentication+jwt' })
      .sign(await importJWK(key, key.alg));
  };
  return { signClientAssertion };
}

function proofFrom({ SUBJECT_TOKEN_FILE: file }: TestSettings) {
  if (file === undefined) return {};
  const subjectToken = async () => {
    const token = await readFile(file, 'utf8');
    return token ? { token, type: 'id_token' } : undefined;
  };
  return { subjectToken };
}

function samlGrants(settings: TestSettings, assertionGrants: object | undefined) {
  if (settings['SAML_PEOPLE'] === undefined) return {};
  const people = JSON.parse(settings['SAML_PEOPLE']) as Record<string, string>;
  const resolvePerson = ({ samlSubject }: SamlPerson): { sub: string } | false => {
    const sub = people[`${samlSubject?.nameId}|${samlSubject?.spNameQualifier}`];
    return sub === undefined ? false : { sub };
  };
  return { assertionGrants: { ...assertionGrants, resolvePerson } };
}
