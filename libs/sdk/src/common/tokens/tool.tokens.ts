import { type ToolMetadata } from '../metadata';
import { type RawMetadataShape } from '../types';
import { tokenFactory } from './base.tokens';

export const FrontMcpToolTokens = {
  type: tokenFactory.type('tool'),
  id: tokenFactory.meta('id'),
  name: tokenFactory.meta('name'),
  aliases: tokenFactory.meta('aliases'),
  title: tokenFactory.meta('title'),
  description: tokenFactory.meta('description'),
  inputSchema: tokenFactory.meta('inputSchema'),
  inputJsonSchema: tokenFactory.meta('inputJsonSchema'),
  outputSchema: tokenFactory.meta('outputSchema'),
  outputJsonSchema: tokenFactory.meta('outputJsonSchema'),
  tags: tokenFactory.meta('tags'),
  annotations: tokenFactory.meta('annotations'),
  icons: tokenFactory.meta('icons'),
  _meta: tokenFactory.meta('_meta'),
  visibility: tokenFactory.meta('visibility'),
  hideFromDiscovery: tokenFactory.meta('hideFromDiscovery'),
  examples: tokenFactory.meta('examples'),
  ui: tokenFactory.meta('ui'), // UI template configuration
  metadata: tokenFactory.meta('metadata'), // used in tool({}) construction
  authProviders: tokenFactory.meta('authProviders'), // Auth provider refs (array)
  rateLimit: tokenFactory.meta('rateLimit'), // Rate limiting configuration
  concurrency: tokenFactory.meta('concurrency'), // Concurrency control configuration
  timeout: tokenFactory.meta('timeout'), // Timeout configuration
  idempotent: tokenFactory.meta('idempotent'),
  availableWhen: tokenFactory.meta('availableWhen'), // Environment availability constraint
  enabled: tokenFactory.meta('enabled'),
  execution: tokenFactory.meta('execution'), // Execution hints (taskSupport, etc.)
  output: tokenFactory.meta('output'), // Output policy (allowNonFinite, schemaMode, ...)
  input: tokenFactory.meta('input'),
} as const satisfies RawMetadataShape<ToolMetadata, ExtendFrontMcpToolMetadata>;

export const extendedToolMetadata = tokenFactory.meta('extendedToolMetadata');
