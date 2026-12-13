/**
 * Metadata types and validation for dependency injection.
 */

export { isProviderScope, PROVIDER_SCOPE_REFUSAL, ProviderScope, type ProviderMetadata } from './provider.metadata.js';
export { providerMetadataSchema, type RawZodShape, type ValidatedProviderMetadata } from './provider.schema.js';
