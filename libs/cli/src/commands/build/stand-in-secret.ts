import { bytesToHex, randomBytes } from '@frontmcp/utils';

/**
 * Starts a server that a build only reads. In production a server that signs its users in refuses to start without
 * `JWT_SECRET`, which a build machine need not have: a random one stands in until the server is up, the start fails, or
 * `stopped` says that nobody waits for it anymore.
 */
export async function withStandInSecret<Server>(start: () => Promise<Server>, stopped?: AbortSignal): Promise<Server> {
  const configured = process.env['JWT_SECRET'];
  if (configured?.trim() || stopped?.aborted) return start();

  const standIn = bytesToHex(randomBytes(32));
  const remove = () => {
    if (process.env['JWT_SECRET'] !== standIn) return;
    if (configured === undefined) delete process.env['JWT_SECRET'];
    else process.env['JWT_SECRET'] = configured;
  };
  process.env['JWT_SECRET'] = standIn;
  stopped?.addEventListener('abort', remove, { once: true });
  try {
    return await start();
  } finally {
    remove();
  }
}
