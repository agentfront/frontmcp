// Code that imports the MCP client itself: its types need @modelcontextprotocol/client, so this one fails without it.
import { Client } from '@frontmcp/protocol/client';

export const used = Client;
