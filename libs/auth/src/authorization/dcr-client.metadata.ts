// authorization/dcr-client.metadata.ts
//
// The client metadata `POST /oauth/register` accepts (RFC 7591), with the size of each field bounded, and the shape a
// dynamically registered client is kept in the token storage. The register flow parses a registration with
// `clientRegistrationSchema`; the registry parses a client it reads back from the token storage with
// `storedClientSchema`, so a stored row is held to the same bounds.

import { internalZ as z } from '@frontmcp/lazy-zod';

/** The most a registration may hold: `redirect_uris` entries, characters per URI, of `client_name` and of `scope`. */
export const CLIENT_METADATA_LIMITS = {
  redirectUris: 10,
  uriLength: 2048,
  clientName: 256,
  scope: 1024,
  listEntries: 10,
} as const;

const redirectUrisSchema = z
  .array(z.string().max(CLIENT_METADATA_LIMITS.uriLength).url())
  .min(1, 'At least one redirect_uri is required')
  .max(CLIENT_METADATA_LIMITS.redirectUris);

const grantTypesSchema = z
  .array(z.enum(['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:device_code']))
  .max(CLIENT_METADATA_LIMITS.listEntries);

const responseTypesSchema = z.array(z.enum(['code'])).max(CLIENT_METADATA_LIMITS.listEntries);

/** A registration request. Fields it does not know are dropped. */
export const clientRegistrationSchema = z.object({
  redirect_uris: redirectUrisSchema,
  token_endpoint_auth_method: z
    .enum(['none', 'client_secret_basic', 'client_secret_post', 'private_key_jwt', 'tls_client_auth'])
    .default('none'),
  // Left out, both grants are registered and returned (RFC 7591 §3.2.1 lets the server choose)
  grant_types: grantTypesSchema.default(['authorization_code', 'refresh_token']),
  response_types: responseTypesSchema.default(['code']),
  client_name: z.string().max(CLIENT_METADATA_LIMITS.clientName).optional(),
  scope: z.string().max(CLIENT_METADATA_LIMITS.scope).optional(),
  /**
   * OpenID Connect client type (SEP-837).
   *
   * MCP 2026-07-28 requires clients to state this during Dynamic Client
   * Registration, because an OIDC authorization server applies different
   * redirect-URI rules per type — a `native` client registering without it
   * can be handed `web` rules and have its loopback/custom-scheme redirect
   * rejected. Defaults to `web`, matching the OIDC registration default, so
   * pre-2026 clients keep working unchanged.
   */
  application_type: z.enum(['web', 'native']).default('web'),
});

/** A dynamically registered client as the token storage keeps it: its secret only as a SHA-256 digest. */
export const storedClientSchema = z.object({
  client_id: z.string().min(1).max(CLIENT_METADATA_LIMITS.uriLength),
  client_secret_sha256: z.string().max(128).optional(),
  token_endpoint_auth_method: z.enum(['none', 'client_secret_basic', 'client_secret_post']),
  grant_types: grantTypesSchema,
  response_types: responseTypesSchema,
  redirect_uris: redirectUrisSchema,
  client_name: z.string().max(CLIENT_METADATA_LIMITS.clientName).optional(),
  scope: z.string().max(CLIENT_METADATA_LIMITS.scope).optional(),
  created_at: z.number(),
});
