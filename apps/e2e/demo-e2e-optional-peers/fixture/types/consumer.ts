// A project's code that uses @frontmcp/sdk and @frontmcp/edge, type-checked against their built declarations with
// skipLibCheck: false, as a project without @modelcontextprotocol/client and @frontmcp/plugin-skilled-openapi has them.
import { createEdgeMcp, type ManagedEdgeConfirmOptions, type ManagedEdgeOptions } from '@frontmcp/edge';
import {
  connect,
  create,
  FrontMcpInstance,
  McpClientService,
  type DirectClient,
  type DirectMcpServer,
  type McpClientConnection,
  type McpRemoteClient,
} from '@frontmcp/sdk';

export const used = [connect, create, createEdgeMcp, FrontMcpInstance, McpClientService];

export type Used = [
  DirectClient,
  DirectMcpServer,
  McpClientConnection,
  McpRemoteClient,
  ManagedEdgeOptions,
  ManagedEdgeConfirmOptions,
];
