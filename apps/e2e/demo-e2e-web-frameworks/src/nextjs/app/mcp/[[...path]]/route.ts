import { handleMcpRequest } from '../../../../mcp-server';

export const GET = (request: Request) => handleMcpRequest(request);
export const POST = GET;
export const DELETE = GET;
export const OPTIONS = GET;
