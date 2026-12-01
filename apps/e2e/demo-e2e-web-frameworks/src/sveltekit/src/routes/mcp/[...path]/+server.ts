import { handleMcpRequest } from '../../../../../mcp-server';

// In a SvelteKit project, type it as `RequestHandler` from './$types'.
export const fallback = ({ request }: { request: Request }) => handleMcpRequest(request);
