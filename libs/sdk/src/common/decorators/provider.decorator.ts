import 'reflect-metadata';

import { frontMcpProviderMetadataSchema, type ProviderMetadata } from '../metadata';
import { FrontMcpProviderTokens } from '../tokens';
import { PARSE_ONCE } from '../utils/parse-once';

/**
 * Decorator that marks a class as a McpProvider module and provides metadata
 */
function FrontMcpProvider(providedMetadata: ProviderMetadata = {}): ClassDecorator {
  return (target: Function) => {
    const metadata = frontMcpProviderMetadataSchema.parse(providedMetadata, PARSE_ONCE);

    Reflect.defineMetadata(FrontMcpProviderTokens.type, true, target);

    for (const property in metadata) {
      Reflect.defineMetadata(FrontMcpProviderTokens[property] ?? property, metadata[property], target);
    }
  };
}

export { FrontMcpProvider, FrontMcpProvider as Provider };
