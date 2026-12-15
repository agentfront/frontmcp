/**
 * Test only: loaded with `--require` into an e2e server, it answers DNS lookups of the hostnames in
 * WAG_E2E_PUBLIC_HOSTS (`host=address,...`) with that address, as a public DNS record would. Other names resolve as
 * usual. The server's own private-address check still runs on every answer.
 */
const dns = require('node:dns');

const publicHosts = new Map();
for (const pair of (process.env.WAG_E2E_PUBLIC_HOSTS || '').split(',')) {
  const [hostname, address] = pair.split('=');
  if (hostname && address) publicHosts.set(hostname, address);
}

const systemLookup = dns.promises.lookup;

dns.promises.lookup = function lookupWithPublicHosts(hostname, options) {
  const address = publicHosts.get(hostname);
  if (address === undefined) return systemLookup.call(this, hostname, options);
  const record = { address, family: 4 };
  const wantsAll = typeof options === 'object' && options !== null && options.all === true;
  return Promise.resolve(wantsAll ? [record] : record);
};
