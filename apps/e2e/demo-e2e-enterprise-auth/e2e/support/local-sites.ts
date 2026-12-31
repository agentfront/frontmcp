import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { makeCa, makeLeaf } from '../../../demo-e2e-redis/e2e/wag-tls-issuers';

export interface LocalSites {
  /** The environment of a server for which these sites are the public ones; it reaches nothing but this machine. */
  env: Record<string, string>;
  stop(): Promise<void>;
}

/** Serve JSON documents by their `https` address, for a server started with `env`, under certificates it trusts. */
export async function startLocalSites(documents: Map<string, unknown>): Promise<LocalSites> {
  const folder = mkdtempSync(join(tmpdir(), 'local-sites-'));
  const hosts = [...new Set([...documents.keys()].map((address) => new URL(address).hostname))];
  const ca = makeCa(folder, 'sites-ca');
  const sites = createServer(makeLeaf(folder, 'sites', ca, hosts), (request, response) => {
    const document = documents.get(`https://${request.headers.host}${request.url}`);
    response.writeHead(document ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(document));
  });
  await new Promise<void>((resolve) => sites.listen(0, '127.0.0.1', resolve));
  const { port } = sites.address() as AddressInfo;
  return {
    env: {
      NODE_OPTIONS: `--require ${join(__dirname, 'loopback-only.cjs')}`,
      NODE_EXTRA_CA_CERTS: ca.certPath,
      LOCAL_SITES: hosts.map((host) => `${host}=${port}`).join(','),
    },
    stop: async () => {
      sites.closeAllConnections();
      await new Promise((resolve) => sites.close(resolve));
      rmSync(folder, { recursive: true, force: true });
    },
  };
}
