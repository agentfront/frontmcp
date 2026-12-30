/**
 * Redis Test Container
 *
 * Starts a Redis container via testcontainers for distributed E2E tests.
 * Skips when Docker is not available or SKIP_REDIS_TESTS=1 is set.
 */

import { GenericContainer, getContainerRuntimeClient, type StartedTestContainer } from 'testcontainers';

export interface RedisContainerInfo {
  /** Redis host (usually localhost) */
  host: string;
  /** Mapped Redis port */
  port: number;
  /** Full Redis URL: redis://host:port */
  url: string;
  /** Stop the container */
  stop: () => Promise<void>;
}

const REDIS_IMAGE = 'redis:7-alpine';
const REDIS_PORT = 6379;
const MEMORY_LIMIT_GB = 0.5;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

/** Publishes its ports on 127.0.0.1 only, unless Docker runs on another machine, whose loopback address is its own. */
class LocalContainer extends GenericContainer {
  protected override async beforeContainerCreated(): Promise<void> {
    const client = await getContainerRuntimeClient();
    if (!LOCAL_HOSTS.has(client.info.containerRuntime.host)) return;
    const bindings = Object.values(this.hostConfig.PortBindings ?? {}) as Array<Array<{ HostIp?: string }>>;
    for (const binding of bindings.flat()) binding.HostIp = '127.0.0.1';
  }
}

/**
 * Start a Redis container for testing.
 *
 * @returns Container info with host, port, url, and stop function
 * @throws When Docker is not available
 */
export async function startRedisContainer(): Promise<RedisContainerInfo> {
  const container: StartedTestContainer = await new LocalContainer(REDIS_IMAGE)
    .withExposedPorts(REDIS_PORT)
    .withResourcesQuota({ memory: MEMORY_LIMIT_GB })
    .withStartupTimeout(30_000)
    .start();

  const host = container.getHost();
  const port = container.getMappedPort(REDIS_PORT);

  return {
    host,
    port,
    url: `redis://${host}:${port}`,
    stop: async () => {
      await container.stop({ timeout: 30_000 });
    },
  };
}

/**
 * Check if distributed tests should be skipped.
 * Returns true if SKIP_REDIS_TESTS=1 or SKIP_DISTRIBUTED_TESTS=1.
 */
export function shouldSkipDistributedTests(): boolean {
  return process.env['SKIP_REDIS_TESTS'] === '1' || process.env['SKIP_DISTRIBUTED_TESTS'] === '1';
}
