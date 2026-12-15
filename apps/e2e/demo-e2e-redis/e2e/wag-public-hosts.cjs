/**
 * Test only: loaded with `--require` into an e2e server, it makes the hostnames in WAG_E2E_PUBLIC_HOSTS
 * (`host=address,...`) look like public hosts served on this machine:
 * - DNS lookups of them answer that address, as a public DNS record would; the server's private-address check still
 *   runs on every answer.
 * - A socket connect to one of them on port 443 that carries its own `lookup` (the pinned fetch's) goes to the local
 *   TLS server named in WAG_E2E_LOCAL_TLS_PORTS (`host=port,...`) once that lookup answered the public address. The
 *   hostname stays the SNI and the name the certificate is checked against.
 * Other names resolve and connect as usual.
 */
const dns = require('node:dns');
const net = require('node:net');

const LOOPBACK = '127.0.0.1';
const HTTPS_PORT = 443;

function hostMap(variable) {
  const map = new Map();
  for (const pair of (process.env[variable] || '').split(',')) {
    const [hostname, value] = pair.split('=');
    if (hostname && value) map.set(hostname, value);
  }
  return map;
}

const publicHosts = hostMap('WAG_E2E_PUBLIC_HOSTS');
const localTlsPorts = hostMap('WAG_E2E_LOCAL_TLS_PORTS');

const systemLookup = dns.promises.lookup;

dns.promises.lookup = function lookupWithPublicHosts(hostname, options) {
  const address = publicHosts.get(hostname);
  if (address === undefined) return systemLookup.call(this, hostname, options);
  const record = { address, family: 4 };
  const wantsAll = typeof options === 'object' && options !== null && options.all === true;
  return Promise.resolve(wantsAll ? [record] : record);
};

/** The pinned lookup's answer, with the public test address swapped for loopback; any other answer is refused. */
function redirectedLookup(hostname, pinnedLookup) {
  const publicAddress = publicHosts.get(hostname);
  const toLoopback = (address) => {
    if (address !== publicAddress) throw new Error(`${hostname} resolved to ${address}, not its test address`);
    return LOOPBACK;
  };
  return (name, options, callback) => {
    pinnedLookup(name, options, (error, address, family) => {
      if (error) return callback(error);
      let redirected;
      try {
        redirected = Array.isArray(address)
          ? address.map((record) => ({ ...record, address: toLoopback(record.address) }))
          : toLoopback(address);
      } catch (refusal) {
        return callback(refusal);
      }
      if (Array.isArray(redirected)) return callback(null, redirected);
      return callback(null, redirected, family);
    });
  };
}

const socketConnect = net.Socket.prototype.connect;

net.Socket.prototype.connect = function connectWithLocalTlsHosts(...args) {
  const options = args[0];
  const isOptionsObject = typeof options === 'object' && options !== null && !Array.isArray(options);
  const localPort = isOptionsObject ? localTlsPorts.get(options.host) : undefined;
  const isPinnedHttps = isOptionsObject && Number(options.port) === HTTPS_PORT && typeof options.lookup === 'function';
  if (localPort === undefined || !isPinnedHttps) return socketConnect.apply(this, args);
  // A copy: tls.connect checks the certificate against the host of the options object it passed
  const redirected = { ...options, port: Number(localPort), lookup: redirectedLookup(options.host, options.lookup) };
  return socketConnect.call(this, redirected, ...args.slice(1));
};
