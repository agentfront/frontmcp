import type { Resource } from '@frontmcp/protocol';
import { matchUriTemplate } from '@frontmcp/utils';

import { MCP_APPS_MIME_TYPE } from '../notification/notification.service';
import { pageAddressOf } from '../tool/ui/remote-page-link';
import type { McpRemoteCapabilities } from './mcp-client.types';

/** The pages that a remote's tools name and its lists of resources leave out, as MCP Apps lets a server do. */
export function unlistedPagesOf({
  tools,
  resources,
  resourceTemplates,
}: Pick<McpRemoteCapabilities, 'tools' | 'resources' | 'resourceTemplates'>): Resource[] {
  const pages = new Map<string, Resource>();
  for (const { name, _meta } of tools) {
    const uri = pageAddressOf(_meta);
    if (uri === undefined || pages.has(uri) || resources.some((resource) => resource.uri === uri)) continue;
    if (resourceTemplates.some(({ uriTemplate }) => matchUriTemplate(uriTemplate, uri))) continue;
    pages.set(uri, {
      uri,
      name: uri,
      description: `The page of the remote tool ${name}`,
      mimeType: MCP_APPS_MIME_TYPE,
    });
  }
  return [...pages.values()];
}
