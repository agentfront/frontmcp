// options/transparent.schema.ts
// Transparent mode - Pass-through OAuth tokens from remote provider

import { internalZ as z } from '@frontmcp/lazy-zod';

import type { RawZodShape } from '../common/zod-utils';
import { holdsSecretKey } from '../jwks/public-key-set';
import type { TransparentAuthOptionsInterface, TransparentResourceMetadataOptions } from './interfaces';
import {
  assertionGrantsOutsideTokenEndpointSchema,
  dpopConfigSchema,
  flatRemoteProviderFields,
  issuerTenantsSchema,
  principalResolverSchema,
  providerConfigSchema,
  publicAccessConfigSchema,
  removedIdJagSchema,
  stdioIdentitySchema,
  tenantResolverSchema,
} from './shared.schemas';

// ============================================
// TRANSPARENT MODE
// Pass-through OAuth tokens from remote provider
// ============================================

export const transparentAuthOptionsSchema = z.object({
  mode: z.literal('transparent'),

  /**
   * Flattened remote provider fields (provider, clientId, clientSecret, scopes, providerConfig)
   */
  ...flatRemoteProviderFields,

  /**
   * Advanced provider configuration. Its `jwks` are published at `/.well-known/jwks.json`, so they hold public keys only.
   */
  providerConfig: providerConfigSchema
    .refine(({ jwks }) => !jwks?.keys.some(holdsSecretKey), {
      path: ['jwks'],
      message:
        'auth.providerConfig.jwks holds a private or symmetric key; they are published, so list public keys only',
    })
    .optional(),

  /**
   * Expected token audience. If not set, the server's address: `FRONTMCP_PUBLIC_URL`, else the request's host when
   * the allowed hosts name it and name no other host, else, in production on Vercel, `VERCEL_PROJECT_PRODUCTION_URL`.
   * A server whose allowed hosts name several hosts (loopback names aside) needs it, or `FRONTMCP_PUBLIC_URL`, to start.
   */
  expectedAudience: z.union([z.string(), z.array(z.string())]).optional(),

  /**
   * Require an `aud` claim. Defaults to `true`: a token with no audience is refused. Set `false` for an
   * identity provider that issues tokens without one.
   */
  requireAudience: z.boolean().optional(),

  /**
   * Check a token's `aud` against the host each request names when neither `expectedAudience`,
   * `FRONTMCP_PUBLIC_URL` nor `security.dnsRebindingProtection.allowedHosts` configures the audience, as 1.12 and
   * earlier did. The client chooses that host, so this is only for migrating; the server warns at startup while it
   * is set. Without it (and without those settings), a production server refuses tokens that carry an `aud`, and
   * any other accepts only its loopback address on `http.port`. Allowed hosts configure the audience only when they
   * name one host (loopback names aside): with several, a server without `expectedAudience`, `FRONTMCP_PUBLIC_URL`
   * or this option refuses to start (`TRANSPARENT_AUDIENCE_REQUIRED`), and with this option it accepts a token for
   * any of them.
   * @default false
   */
  audienceFromRequestHost: z.boolean().optional(),

  /**
   * Sign-in details published in the protected resource metadata (#1360): `client_id` (`true` publishes
   * `clientId`) and `audience` (`true` publishes the audience this server checks).
   */
  resourceMetadata: z
    .object({
      clientId: z.union([z.literal(true), z.string().min(1)]).optional(),
      audience: z.union([z.literal(true), z.string().min(1)]).optional(),
    } satisfies RawZodShape<TransparentResourceMetadataOptions>)
    .optional(),

  /**
   * Required scopes for access
   * Empty array means any valid token is accepted
   * @default []
   */
  requiredScopes: z.array(z.string()).default([]),

  /**
   * Decides who a verified token speaks for: a person, a machine or no one (#1363)
   */
  principal: principalResolverSchema.optional(),
  // How the caller's tenant is read from a verified token (#1630)
  tenant: tenantResolverSchema.optional(),
  // With `tenant`, refuse a verified token whose tenant resolves to nothing (default true)
  tenantRequired: z.boolean().optional(),
  // The tenants an issuer other than the server's own may place its users in
  issuerTenants: issuerTenantsSchema.optional(),

  /**
   * Allow anonymous fallback when no token is provided
   * @default false
   */
  allowAnonymous: z.boolean().default(false),

  /**
   * Scopes granted to anonymous sessions (when allowAnonymous=true)
   * @default ['anonymous']
   */
  anonymousScopes: z.array(z.string()).default(['anonymous']),

  /**
   * Public access config for anonymous users (when allowAnonymous=true)
   */
  publicAccess: publicAccessConfigSchema.optional(),
  stdio: stdioIdentitySchema.optional(),
  dpop: dpopConfigSchema.optional(),
  assertionGrants: assertionGrantsOutsideTokenEndpointSchema,
  idJag: removedIdJagSchema,
} satisfies RawZodShape<TransparentAuthOptionsInterface>);

// ============================================
// TYPE EXPORTS
// ============================================

export type TransparentAuthOptions = z.infer<typeof transparentAuthOptionsSchema>;
export type TransparentAuthOptionsInput = TransparentAuthOptionsInterface;
