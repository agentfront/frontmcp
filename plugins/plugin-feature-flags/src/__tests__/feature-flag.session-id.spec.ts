/** What a flag service knows a session by: a keyed hash, stable on every instance with the same `MCP_SESSION_SECRET`. */
import { featureFlagSessionId } from '../feature-flag.session-id';

const saved = process.env['MCP_SESSION_SECRET'];

/** The hash of `id` in a process of its own, with this `MCP_SESSION_SECRET`. */
function inNewProcess(id: string, secret: string | undefined): string {
  if (secret === undefined) delete process.env['MCP_SESSION_SECRET'];
  else process.env['MCP_SESSION_SECRET'] = secret;
  let hash = '';
  jest.isolateModules(() => {
    const fresh = require('../feature-flag.session-id') as { featureFlagSessionId: typeof featureFlagSessionId };
    hash = fresh.featureFlagSessionId(id);
  });
  return hash;
}

describe('featureFlagSessionId', () => {
  afterEach(() => {
    if (saved === undefined) delete process.env['MCP_SESSION_SECRET'];
    else process.env['MCP_SESSION_SECRET'] = saved;
  });

  it('gives a session one value of 32 hex digits, and another session another', () => {
    expect(featureFlagSessionId('session-1')).toMatch(/^[0-9a-f]{32}$/);
    expect(featureFlagSessionId('session-1')).toBe(featureFlagSessionId('session-1'));
    expect(featureFlagSessionId('session-1')).not.toBe(featureFlagSessionId('session-2'));
  });

  it('gives the same value on instances that share MCP_SESSION_SECRET', () => {
    const value = inNewProcess('session-1', 'shared-by-the-instances');

    expect(inNewProcess('session-1', 'shared-by-the-instances')).toBe(value);
    expect(inNewProcess('session-1', 'of-another-deployment')).not.toBe(value);
  });

  it('gives each process its own values without MCP_SESSION_SECRET', () => {
    expect(inNewProcess('session-1', undefined)).not.toBe(inNewProcess('session-1', undefined));
  });
});
