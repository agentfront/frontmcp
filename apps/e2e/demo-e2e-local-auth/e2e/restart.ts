import { type TestServer } from '@frontmcp/testing';

/**
 * Starts a server again on the port the stopped one had. The port is part of the issuer, and an issuer's users find
 * nothing of another one's: when another process has taken the port, the error says so, not a missing value.
 */
export async function startAgain(
  stopped: TestServer,
  start: (port: number) => Promise<TestServer>,
): Promise<TestServer> {
  const { port } = stopped.info;
  const server = await start(port);
  if (server.info.port === port) return server;
  await server.stop();
  throw new Error(
    `The server started again on port ${server.info.port}: another process has taken port ${port} of the first start, ` +
      'and another port is another issuer. Run the test again.',
  );
}
