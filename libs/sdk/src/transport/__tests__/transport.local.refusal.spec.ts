/**
 * A request the local transport fails is answered with its JSON-RPC refusal, at its status and with its headers: a
 * session that cannot be reconstructed for a verified token is a 401 that carries the `WWW-Authenticate` challenge the
 * client re-authenticates with.
 */
import 'reflect-metadata';

import { UnauthorizedError } from '../../errors';
import { LocalTransporter } from '../transport.local';

function transporterFailingWith(error: Error): LocalTransporter {
  const transporter = Object.create(LocalTransporter.prototype) as LocalTransporter;
  const failing = () => Promise.reject(error);
  const adapter = {
    get ready() {
      return failing();
    },
    handleRequest: failing,
  };
  Object.assign(transporter, { adapter });
  return transporter;
}

function recordingResponse() {
  const written: string[] = [];
  const response = {
    headers: {} as Record<string, string>,
    setHeader: jest.fn((name: string, value: string) => {
      written.push(`header ${name}`);
      response.headers[name] = value;
    }),
    status: jest.fn((code: number) => {
      written.push(`status ${code}`);
      return response;
    }),
    json: jest.fn((body: unknown) => {
      written.push('body');
      return body;
    }),
  };
  return { response, written };
}

const sessionLost = new UnauthorizedError('Session could not be reconstructed for the provided token.', 'Bearer');
const request = { body: { jsonrpc: '2.0', id: 9, method: 'tools/list' } };

describe('LocalTransporter refusing a request it failed', () => {
  beforeEach(() => jest.spyOn(console, 'error').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it.each(['handleRequest', 'initialize'] as const)(
    '%s sends the WWW-Authenticate challenge before the 401 and its body',
    async (method) => {
      const { response, written } = recordingResponse();

      await transporterFailingWith(sessionLost)[method](request as never, response as never);

      expect(response.headers).toEqual({ 'WWW-Authenticate': 'Bearer' });
      expect(written).toEqual(['header WWW-Authenticate', 'status 401', 'body']);
      expect(response.json).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 9,
          error: expect.objectContaining({ data: expect.objectContaining({ code: 'UNAUTHORIZED' }) }),
        }),
      );
    },
  );

  it('sends no challenge for a refusal that has none', async () => {
    const { response } = recordingResponse();

    await transporterFailingWith(new Error('the adapter broke')).handleRequest(request as never, response as never);

    expect(response.setHeader).not.toHaveBeenCalled();
    expect(response.status).toHaveBeenCalledWith(500);
  });
});
