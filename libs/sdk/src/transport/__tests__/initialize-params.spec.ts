import { DEFAULT_MAX_CLIENT_DATA_BYTES, initializeBodyRefusalOf, MAX_CLIENT_DATA_LENGTH } from '../initialize-params';

const bodyWith = (params: object) => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'app', version: '1' }, ...params },
});
const declaring = (characters: number, character = 'n') =>
  bodyWith({ capabilities: { experimental: { 'example.com/note': { note: character.repeat(characters) } } } });

describe('initializeBodyRefusalOf', () => {
  it('takes what a session may keep, and refuses more as invalid params', () => {
    expect(initializeBodyRefusalOf(bodyWith({}), undefined)).toBeUndefined();
    expect(initializeBodyRefusalOf(declaring(DEFAULT_MAX_CLIENT_DATA_BYTES - 1_000), undefined)).toBeUndefined();
    expect(initializeBodyRefusalOf(declaring(DEFAULT_MAX_CLIENT_DATA_BYTES), undefined)).toMatchObject({
      code: 'CLIENT_DATA_TOO_LARGE',
      mcpErrorCode: -32602,
      message: expect.stringContaining('transport.sessions.maxClientDataBytes'),
    });
  });

  it('counts bytes, up to the configured limit', () => {
    const transport = { sessions: { maxClientDataBytes: 1_000 } };
    expect(initializeBodyRefusalOf(declaring(500), transport)).toBeUndefined();
    expect(initializeBodyRefusalOf(declaring(500, '\u00e9'), transport)).toBeDefined();
  });

  it('counts each member of the client info and of the capabilities', () => {
    const note = 'n'.repeat(DEFAULT_MAX_CLIENT_DATA_BYTES);
    const clientInfo = { name: 'app', version: '1' };
    for (const params of [
      { clientInfo: { ...clientInfo, title: note } },
      { clientInfo: { ...clientInfo, websiteUrl: note } },
      { clientInfo: { ...clientInfo, icons: [{ src: note }] } },
      { capabilities: { tasks: { requests: { note } } } },
      { capabilities: { extensions: { 'example.com/note': { note } } } },
    ]) {
      expect(initializeBodyRefusalOf(bodyWith(params), undefined)).toMatchObject({ code: 'CLIENT_DATA_TOO_LARGE' });
    }
  });

  it('counts characters for a session with a limit of its own, and still looks at its version', () => {
    const own = { hasOwnLimit: true };
    const transport = { sessions: { maxClientDataBytes: 1_000 } };
    expect(initializeBodyRefusalOf(declaring(MAX_CLIENT_DATA_LENGTH - 200, '\u6f22'), transport, own)).toBeUndefined();
    expect(initializeBodyRefusalOf(declaring(MAX_CLIENT_DATA_LENGTH), transport, own)).toMatchObject({
      code: 'SESSION_DATA_TOO_LARGE',
    });
    expect(initializeBodyRefusalOf(bodyWith({ protocolVersion: 'latest' }), undefined, own)).toBeDefined();
  });

  it('counts a text id, and takes exactly the limit', () => {
    const { clientInfo } = bodyWith({}).params;
    const transport = { sessions: { maxClientDataBytes: JSON.stringify([clientInfo, {}]).length } };
    expect(initializeBodyRefusalOf(bodyWith({}), transport)).toBeUndefined();
    expect(initializeBodyRefusalOf({ ...bodyWith({}), id: 'i' }, transport)).toBeDefined();
  });

  it('does not count what the schema leaves out', () => {
    const capabilities = { roots: { listChanged: true, note: 'n'.repeat(100_000) } };
    expect(initializeBodyRefusalOf(bodyWith({ capabilities }), undefined)).toBeUndefined();
  });

  it('refuses a version that is no date, and leaves a body of another shape to its parser', () => {
    expect(initializeBodyRefusalOf(bodyWith({ protocolVersion: 'latest' }), undefined)).toMatchObject({
      code: 'UNSUPPORTED_CLIENT_VERSION',
    });
    expect(initializeBodyRefusalOf(bodyWith({ protocolVersion: '2999-01-01' }), undefined)).toBeUndefined();
    expect(initializeBodyRefusalOf({ method: 'initialize' }, undefined)).toBeUndefined();
  });
});
