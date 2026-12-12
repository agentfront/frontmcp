import { defineEventHandler, toWebRequest } from 'h3-v1';

import { handleMcpRequest } from '../../../mcp-server';

export const mcpEventHandler = defineEventHandler((event) => handleMcpRequest(toWebRequest(event)));
