import type { Transport } from '@frontmcp/protocol';

import { RawSessionClient } from '../raw-session-client';

describe('RawSessionClient', () => {
  it('rejects a request the transport fails to send', async () => {
    const transport = {
      start: async () => undefined,
      send: async () => {
        throw new Error('the connection is closed');
      },
      close: async () => undefined,
    } as unknown as Transport;

    await expect(new RawSessionClient(transport).request('skills/list', {})).rejects.toThrow(
      'the connection is closed',
    );
  });
});
