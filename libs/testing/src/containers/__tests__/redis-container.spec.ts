import { GenericContainer } from 'testcontainers';

import { startRedisContainer } from '../redis-container';

let dockerHost = 'localhost';

jest.mock('testcontainers', () => ({
  ...jest.requireActual('testcontainers'),
  getContainerRuntimeClient: async () => ({ info: { containerRuntime: { host: dockerHost } } }),
}));

interface CreatedContainer {
  hostConfig: { Memory?: number; PortBindings: Record<string, Array<{ HostIp?: string }>> };
  beforeContainerCreated?(): Promise<void>;
}

describe('startRedisContainer', () => {
  async function createdHostConfig(): Promise<CreatedContainer['hostConfig']> {
    let created: CreatedContainer | undefined;
    jest.spyOn(GenericContainer.prototype, 'start').mockImplementation(async function (this: unknown) {
      created = this as CreatedContainer;
      await created.beforeContainerCreated?.();
      return { getHost: () => dockerHost, getMappedPort: () => 49_153, stop: async () => undefined } as never;
    });
    const info = await startRedisContainer();
    expect(info).toMatchObject({ host: dockerHost, port: 49_153, url: `redis://${dockerHost}:49153` });
    if (!created) throw new Error('no container was started');
    return created.hostConfig;
  }

  afterEach(() => jest.restoreAllMocks());

  it('limits the memory, and publishes the port on 127.0.0.1 only', async () => {
    dockerHost = 'localhost';
    const hostConfig = await createdHostConfig();

    expect(hostConfig.Memory).toBe(512 * 1024 ** 2);
    expect(hostConfig.PortBindings['6379/tcp']).toEqual([expect.objectContaining({ HostIp: '127.0.0.1' })]);
  });

  it('publishes the port on every address of a Docker host on another machine', async () => {
    dockerHost = 'docker.example.com';
    const hostConfig = await createdHostConfig();

    expect(hostConfig.PortBindings['6379/tcp'][0].HostIp).toBeUndefined();
  });
});
