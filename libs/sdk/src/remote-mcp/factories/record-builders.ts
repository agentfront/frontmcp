/**
 * @file record-builders.ts
 * @description Functions that build standard records using factory-created context classes.
 *
 * These builders create ToolClassTokenRecord, ResourceClassTokenRecord, and PromptClassTokenRecord
 * with dynamically created context classes that forward execution to remote MCP servers.
 */

import type { Type } from '@frontmcp/di';
import type { Prompt, Resource, ResourceTemplate, Tool } from '@frontmcp/protocol';
import { namespacedName } from '@frontmcp/utils';

import {
  PromptKind,
  ResourceKind,
  ResourceTemplateKind,
  ToolKind,
  type PromptClassTokenRecord,
  type PromptEntry,
  type PromptMetadata,
  type ResourceClassTokenRecord,
  type ResourceEntry,
  type ResourceMetadata,
  type ResourceTemplateClassTokenRecord,
  type ResourceTemplateMetadata,
  type ToolClassTokenRecord,
  type ToolContext,
  type ToolMetadata,
} from '../../common';
import type { McpClientService } from '../mcp-client.service';
import {
  createRemotePromptContextClass,
  createRemoteResourceContextClass,
  createRemoteToolContextClass,
} from './context-factories';

/**
 * Build a ToolClassTokenRecord for a remote tool.
 *
 * Uses CLASS_TOKEN kind with a dynamically created context class.
 * The context class closes over mcpClient, remoteAppId, and the tool name.
 *
 * @param remoteTool - The tool definition from the remote MCP server
 * @param mcpClient - The MCP client service for remote communication
 * @param remoteAppId - The ID of the remote app
 * @param namespace - Optional namespace prefix for the tool name
 */
export function buildRemoteToolRecord(
  remoteTool: Tool,
  mcpClient: McpClientService,
  remoteAppId: string,
  namespace?: string,
): ToolClassTokenRecord {
  const toolName = namespace ? namespacedName(namespace, remoteTool.name) : remoteTool.name;

  const ContextClass = createRemoteToolContextClass(mcpClient, remoteAppId, remoteTool.name);

  // rawInputSchema and rawOutputSchema are internal passthrough fields (not part of the public ToolMetadata interface)
  const metadata: ToolMetadata & Record<string, unknown> = {
    name: toolName,
    id: toolName,
    ...(remoteTool.title !== undefined && { title: remoteTool.title }),
    // The remote tool's own `_meta`, such as an MCP Apps `ui.visibility` that keeps it from the model
    ...(remoteTool._meta !== undefined && { _meta: remoteTool._meta }),
    description: remoteTool.description || `Remote tool: ${remoteTool.name}`,
    inputSchema: {},
    rawInputSchema: remoteTool.inputSchema,
    rawOutputSchema: remoteTool.outputSchema,
    outputSchema: 'json' as ToolMetadata['outputSchema'],
    annotations: {
      ...remoteTool.annotations,
      'frontmcp:remote': true,
      'frontmcp:remoteAppId': remoteAppId,
      'frontmcp:remoteTool': remoteTool.name,
    },
  };

  return {
    kind: ToolKind.CLASS_TOKEN,
    // Cast to Type<ToolContext> - the factory creates a class that extends ToolContext
    provide: ContextClass as Type<ToolContext>,
    metadata,
  };
}

/**
 * Build a ResourceClassTokenRecord for a remote resource.
 *
 * @param remoteResource - The resource definition from the remote MCP server
 * @param mcpClient - The MCP client service for remote communication
 * @param remoteAppId - The ID of the remote app
 * @param namespace - Optional namespace prefix for the resource name
 */
export function buildRemoteResourceRecord(
  remoteResource: Resource,
  mcpClient: McpClientService,
  remoteAppId: string,
  namespace?: string,
): ResourceClassTokenRecord {
  const resourceName = namespace ? namespacedName(namespace, remoteResource.name) : remoteResource.name;

  const ContextClass = createRemoteResourceContextClass(mcpClient, remoteAppId);

  const metadata: ResourceMetadata = {
    name: resourceName,
    ...(remoteResource.title !== undefined && { title: remoteResource.title }),
    description: remoteResource.description || `Remote resource: ${remoteResource.name}`,
    uri: remoteResource.uri,
    mimeType: remoteResource.mimeType,
    // Such as the domains an MCP Apps page may use
    ...(remoteResource._meta !== undefined && { _meta: remoteResource._meta }),
  };

  return {
    kind: ResourceKind.CLASS_TOKEN,
    // Cast to Type<ResourceEntry> - the factory creates a context class that's instantiated by ResourceInstance
    provide: ContextClass as unknown as Type<ResourceEntry>,
    metadata,
  };
}

/**
 * Build a ResourceTemplateClassTokenRecord for a remote resource template.
 *
 * @param remoteTemplate - The resource template definition from the remote MCP server
 * @param mcpClient - The MCP client service for remote communication
 * @param remoteAppId - The ID of the remote app
 * @param namespace - Optional namespace prefix for the resource name
 */
export function buildRemoteResourceTemplateRecord(
  remoteTemplate: ResourceTemplate,
  mcpClient: McpClientService,
  remoteAppId: string,
  namespace?: string,
): ResourceTemplateClassTokenRecord {
  const resourceName = namespace ? namespacedName(namespace, remoteTemplate.name) : remoteTemplate.name;

  const ContextClass = createRemoteResourceContextClass(mcpClient, remoteAppId);

  const metadata: ResourceTemplateMetadata = {
    name: resourceName,
    ...(remoteTemplate.title !== undefined && { title: remoteTemplate.title }),
    description: remoteTemplate.description || `Remote resource template: ${remoteTemplate.name}`,
    uriTemplate: remoteTemplate.uriTemplate,
    mimeType: remoteTemplate.mimeType,
    ...(remoteTemplate._meta !== undefined && { _meta: remoteTemplate._meta }),
  };

  return {
    kind: ResourceTemplateKind.CLASS_TOKEN,
    // Cast to Type<ResourceEntry> - the factory creates a context class that's instantiated by ResourceInstance
    provide: ContextClass as unknown as Type<ResourceEntry>,
    metadata,
  };
}

/**
 * Build a PromptClassTokenRecord for a remote prompt.
 *
 * @param remotePrompt - The prompt definition from the remote MCP server
 * @param mcpClient - The MCP client service for remote communication
 * @param remoteAppId - The ID of the remote app
 * @param namespace - Optional namespace prefix for the prompt name
 */
export function buildRemotePromptRecord(
  remotePrompt: Prompt,
  mcpClient: McpClientService,
  remoteAppId: string,
  namespace?: string,
): PromptClassTokenRecord {
  const promptName = namespace ? namespacedName(namespace, remotePrompt.name) : remotePrompt.name;

  const ContextClass = createRemotePromptContextClass(mcpClient, remoteAppId, remotePrompt.name);

  const metadata: PromptMetadata = {
    name: promptName,
    ...(remotePrompt.title !== undefined && { title: remotePrompt.title }),
    description: remotePrompt.description || `Remote prompt: ${remotePrompt.name}`,
    arguments:
      remotePrompt.arguments?.map((arg) => ({
        name: arg.name,
        description: arg.description,
        required: arg.required,
      })) || [],
  };

  return {
    kind: PromptKind.CLASS_TOKEN,
    // Cast to Type<PromptEntry> - the factory creates a context class that's instantiated by PromptInstance
    provide: ContextClass as unknown as Type<PromptEntry>,
    metadata,
  };
}
