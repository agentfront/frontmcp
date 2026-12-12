import { defineHandler } from 'h3';

import { handleMcpRequest } from '../../mcp-server';

export const mcpHandler = defineHandler((event) => handleMcpRequest(event.req));
