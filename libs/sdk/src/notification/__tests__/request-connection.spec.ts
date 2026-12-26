import { type McpServer } from '@frontmcp/protocol';

import { askingOnItsStream, runningRequestOn } from '../request-connection';

describe('runningRequestOn', () => {
  /** A server whose transport answers request 7 on a stream, as that of the MCP SDK keeps it. */
  const serverWith = (streams: object) =>
    ({ transport: { _requestToStreamMapping: new Map([[7, 'its-stream']]), ...streams } }) as unknown as McpServer;
  const open = { _streamMapping: new Map([['its-stream', {}]]) };
  const dropped = { _streamMapping: new Map() };

  it.each([
    ['its stream is open', serverWith(open), 7],
    [
      'its stream is open, over the transport for Node.js',
      { transport: { _webStandardTransport: serverWith(open).transport } },
      7,
    ],
    ['the client dropped its stream', serverWith(dropped), undefined],
    ['the client can resume its stream', serverWith({ ...dropped, _eventStore: {} }), 7],
    ['it is answered', serverWith({ ...open, _eventStore: {}, _requestToStreamMapping: new Map() }), undefined],
    ['there is one stream for everything', { transport: {} }, undefined],
    ['the server is closed', {}, undefined],
  ])('names the request of the running code when %s: %#', async (_when, given, requestId) => {
    const server = given as McpServer;
    const asked = askingOnItsStream(server, async () => {
      await Promise.resolve();
      return runningRequestOn(server);
    });

    expect(await asked({}, { requestId: 7 })).toBe(requestId);
    expect(runningRequestOn(server)).toBeUndefined();
  });

  it('names it to the server it came to alone, as a second transport of a session has streams of its own', () => {
    const [own, first] = [serverWith(open), serverWith(open)];

    expect(askingOnItsStream(own, () => runningRequestOn(first))({}, { requestId: 7 })).toBeUndefined();
  });

  it('names none for a notification of the client, which has no answer', () => {
    const server = serverWith(open);

    expect(askingOnItsStream(server, () => runningRequestOn(server))({}, {})).toBeUndefined();
  });
});
