import { networkInterfaces } from 'node:os';

import { MockAPIServer } from '../mock-api-server';
import { MockCimdServer } from '../mock-cimd-server';

/** An address of this machine other than loopback, when it has one. */
const ownAddress = Object.values(networkInterfaces())
  .flat()
  .find((address) => address?.family === 'IPv4' && !address.internal)?.address;
const withOwnAddress = ownAddress ? it : it.skip;

describe('the URLs the mock servers hand out', () => {
  const stops: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const stop of stops.splice(0)) await stop();
  });

  withOwnAddress('name the address MockAPIServer listens on, where its spec answers', async () => {
    const server = new MockAPIServer({ host: ownAddress, openApiSpec: { openapi: '3.0.0' } });
    stops.push(() => server.stop());
    const info = await server.start();

    expect(info.specUrl).toBe(`http://${ownAddress}:${info.port}/openapi.json`);
    expect(await (await fetch(info.specUrl)).json()).toEqual({ openapi: '3.0.0' });
  });

  withOwnAddress('name the address MockCimdServer listens on in a client id, where its document answers', async () => {
    const server = new MockCimdServer({ host: ownAddress });
    stops.push(() => server.stop());
    const info = await server.start();

    const clientId = server.registerClient({ name: 'Test Client' });

    expect(clientId.startsWith(`http://${ownAddress}:${info.port}/`)).toBe(true);
    expect(((await (await fetch(clientId)).json()) as { client_id: string }).client_id).toBe(clientId);
  });

  it('name an advertised origin in the base URL, the spec URL and each client id', async () => {
    const api = new MockAPIServer({ advertisedOrigin: 'http://api.test:8080', openApiSpec: {} });
    const cimd = new MockCimdServer({ advertisedOrigin: 'http://cimd.test:8081' });
    stops.push(
      () => api.stop(),
      () => cimd.stop(),
    );

    expect(await api.start()).toMatchObject({
      baseUrl: 'http://api.test:8080',
      specUrl: 'http://api.test:8080/openapi.json',
    });
    await cimd.start();
    expect(cimd.registerClient({ name: 'Test Client' }).startsWith('http://cimd.test:8081/')).toBe(true);
  });
});
