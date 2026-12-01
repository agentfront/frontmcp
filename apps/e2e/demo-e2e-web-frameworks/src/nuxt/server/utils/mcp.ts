import { defineEventHandler, toWebRequest } from 'h3';

import { handleMcpRequest } from '../../../mcp-server';

export const mcpEventHandler = defineEventHandler((event) => handleMcpRequest(toWebRequest(event)));
