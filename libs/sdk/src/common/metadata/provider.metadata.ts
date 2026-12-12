import { ProviderScope, type ProviderMetadata as DiProviderMetadata } from '@frontmcp/di';
import { internalZ as z } from '@frontmcp/lazy-zod';

import { type RawZodShape } from '../types';

/** Declarative metadata of a FrontMCP provider. */
export interface ProviderMetadata extends DiProviderMetadata {
  /**
   * Valid on `@FrontMcp({ providers })` only. A server provider is built once per server and every endpoint (each
   * app of `splitByApp`, each `standalone` app, and the root) uses that instance. `perEndpoint: true` builds one
   * instance per endpoint instead, as 1.x did for every server provider; such a provider may inject the endpoint's
   * own tokens (`Scope`, `ScopeEntry`, `FrontMcpContextStorage`, `EventPublisher`, ...). `@App({ providers })`
   * refuses it: an app's providers already belong to its endpoint.
   * @default false
   */
  perEndpoint?: boolean;
}

/**
 * FrontMCP-specific schema for provider metadata validation.
 * Uses the base ProviderMetadata interface from DI.
 */
export const frontMcpProviderMetadataSchema = z
  .object({
    id: z.string().optional(),
    name: z.string().min(1).optional(),
    description: z.string().optional(),
    scope: z
      .nativeEnum(ProviderScope, {
        error:
          "scope is 'global' or 'context'; 'session' and 'request' are removed (BC2-180): use ProviderScope.CONTEXT",
      })
      .optional()
      .default(ProviderScope.GLOBAL),
    perEndpoint: z.boolean().optional(),
  } satisfies RawZodShape<ProviderMetadata>)
  .strict();
