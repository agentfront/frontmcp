import { AuthorityDeniedError } from '@frontmcp/auth';

import { toMcpAnswer } from '../mcp-answer';
import { AuthorityDeniedMcpError } from '../mcp.error';

const denial = () =>
  new AuthorityDeniedError({
    entryType: 'Tool',
    entryName: 'billing.refund',
    deniedBy: "roles.any: user has none of 'admin', 'finance'",
    denial: { kind: 'roles', path: 'roles.any', expected: ['admin', 'finance'], actual: [] } as never,
    requiredScopes: ['billing:admin'],
  });

describe('an authorities refusal answer (#1751)', () => {
  const previousNodeEnv = process.env['NODE_ENV'];

  afterEach(() => {
    process.env['NODE_ENV'] = previousNodeEnv;
  });

  it.each(['production', 'development', 'test'])('names the entry only in %s, with the scopes that grant it', (env) => {
    process.env['NODE_ENV'] = env;
    const error = new AuthorityDeniedMcpError(denial());

    expect(error.getPublicMessage()).toBe('Access denied to Tool "billing.refund"');
    expect(error.publicData()).toEqual({ requiredScopes: ['billing:admin'] });
    expect(JSON.stringify(error.toJsonRpcError())).not.toMatch(/finance|roles\.any|deniedBy|denial/);
  });

  it('carries no data at all when no scope grants the entry', () => {
    const error = new AuthorityDeniedMcpError(
      new AuthorityDeniedError({ entryType: 'Prompt', entryName: 'ops.brief', deniedBy: 'tenant mismatch' }),
    );

    expect(error.publicData()).toEqual({});
  });

  it.each([true, false])(
    'answers tools/call and prompts/get without the policy, its stack included (isDevelopment %s)',
    (isDevelopment) => {
      const tool = toMcpAnswer(denial(), { method: 'tools/call', isDevelopment });
      const prompt = toMcpAnswer(denial(), { method: 'prompts/get', isDevelopment });
      // What a client receives: the answer without the server-side error it was built from
      const answer = (value: object) => JSON.stringify({ ...value, error: undefined });

      expect(tool.outcome).toBe('result');
      expect(answer(tool)).not.toMatch(/finance|roles\.any|deniedBy/);
      expect(answer(prompt)).not.toMatch(/finance|roles\.any|deniedBy/);
      expect(JSON.stringify(new AuthorityDeniedMcpError(denial()).toMcpError(isDevelopment))).not.toMatch(
        /finance|roles\.any/,
      );
      expect(prompt).toMatchObject({
        outcome: 'protocol',
        jsonRpc: { code: -32003, data: { code: 'AUTHORITY_DENIED' } },
      });
    },
  );
});
