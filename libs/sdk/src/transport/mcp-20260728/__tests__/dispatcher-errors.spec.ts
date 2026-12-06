import { frameworkMcpError } from '@frontmcp/protocol';

import { InternalMcpError, MissingClientCapabilityError, ResourceNotFoundError } from '../../../errors';
import { toJsonRpcError } from '../dispatcher';

describe('toJsonRpcError (2026-07-28)', () => {
  const originalNodeEnv = process.env['NODE_ENV'];

  afterEach(() => {
    if (originalNodeEnv === undefined) delete process.env['NODE_ENV'];
    else process.env['NODE_ENV'] = originalNodeEnv;
  });

  it('answers resource-not-found with -32602 and a message without the retired code', () => {
    const { error } = toJsonRpcError(frameworkMcpError(-32002, 'Resource not found: nothing://here'));

    expect(error).toMatchObject({ code: -32602, message: 'Resource not found: nothing://here' });
  });

  it('keeps the JSON-RPC shape an error declares, with data.code and data.errorId', () => {
    const notFound = new ResourceNotFoundError('orders://1');

    const { error } = toJsonRpcError(notFound, 'resources/read');

    expect(error).toMatchObject({
      code: -32602,
      message: 'Resource not found: orders://1',
      data: { uri: 'orders://1', code: 'RESOURCE_NOT_FOUND', errorId: notFound.errorId, timestamp: expect.any(String) },
    });
  });

  it('answers a missing client capability -32021 with HTTP 400 and the capabilities it needs', () => {
    const missing = new MissingClientCapabilityError({ elicitation: { url: {} } });

    const mapped = toJsonRpcError(missing, 'tools/call');

    expect(mapped.status).toBe(400);
    expect(mapped.error).toMatchObject({
      code: -32021,
      data: { code: 'MISSING_REQUIRED_CLIENT_CAPABILITY', requiredCapabilities: { elicitation: { url: {} } } },
    });
  });

  it('hides an internal message in production', () => {
    process.env['NODE_ENV'] = 'production';

    const { error } = toJsonRpcError(new InternalMcpError('connect ECONNREFUSED 10.0.3.7:5432'));

    expect(error.code).toBe(-32603);
    expect(error.message).not.toContain('ECONNREFUSED');
  });
});
