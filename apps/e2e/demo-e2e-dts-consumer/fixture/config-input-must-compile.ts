import 'reflect-metadata';

import {
  DynamicPlugin,
  FrontMcp,
  Plugin,
  type FrontMcpConfigType,
  type FrontMcpMetadata,
  type PluginType,
} from '@frontmcp/sdk';

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

// A plugin that takes no options names no type arguments.
@Plugin({ name: 'audit' })
export class AuditPlugin extends DynamicPlugin {}

export const audit: PluginType = AuditPlugin.init();

// One pagination field is enough, and info takes a description.
@FrontMcp({
  info: { name: 'paged', version: '1.0.0', description: 'Pages its tool list.' },
  apps: [],
  plugins: [AuditPlugin.init()],
  pagination: { tools: { mode: 'auto' } },
})
export class PagedServer {}

// What the server reads keeps every pagination field.
type MetadataPageSize = NonNullable<NonNullable<FrontMcpMetadata['pagination']>['tools']>['pageSize'];
type ParsedPageSize = NonNullable<NonNullable<FrontMcpConfigType['pagination']>['tools']>['pageSize'];
export const metadataPageSize: Equals<MetadataPageSize, number> = true;
export const parsedPageSize: Equals<ParsedPageSize, number> = true;
