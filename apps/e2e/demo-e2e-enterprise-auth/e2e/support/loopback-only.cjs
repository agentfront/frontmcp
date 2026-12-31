/**
 * Loaded with `--require` into the conformance suite and everything it starts, and into a server that reads documents of
 * public sites: a process connects to this machine only, and a server that names no address listens on 127.0.0.1 instead
 * of every address. LOCAL_SITES (`host=port,...`) names public sites served here: their names have a public address, and
 * a connection to their port 443 goes to that local port.
 */
const dns = require('node:dns');
const net = require('node:net');

/** Never routed (RFC 5737), and not a private address to the server's check. */
const PUBLIC_TEST_ADDRESS = { address: '203.0.113.10', family: 4 };
const localSites = new Map((process.env.LOCAL_SITES || '').split(',').map((site) => site.split('=')));

const lookup = dns.promises.lookup;
dns.promises.lookup = function lookupLocalSites(hostname, options) {
  if (!localSites.has(hostname)) return lookup.call(this, hostname, options);
  return Promise.resolve(options?.all ? [PUBLIC_TEST_ADDRESS] : PUBLIC_TEST_ADDRESS);
};

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function connectToLoopback(...args) {
  // `net.connect` passes its arguments on as one normalized list
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  const isAddress = typeof first === 'object' && first !== null;
  const host = isAddress ? first.host : second;
  if (isAddress && localSites.has(host) && Number(first.port) === 443) {
    // A copy: TLS checks the certificate against the host of the object it passed
    const site = { ...first, host: '127.0.0.1', port: Number(localSites.get(host)), lookup: undefined };
    return connect.call(this, site, ...args.slice(1));
  }
  const isLocalSocket = isAddress ? first.path !== undefined : typeof first === 'string' && !Number(first);
  if (!isLocalSocket && typeof host === 'string' && !LOOPBACK.has(host)) {
    throw new Error(`this test may not connect to ${host}`);
  }
  return connect.apply(this, args);
};

const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function listenOnLoopback(first, ...rest) {
  const isPort = typeof first === 'number' || (typeof first === 'string' && Number.isInteger(Number(first)));
  if (isPort && typeof rest[0] !== 'string') {
    const onListening = rest.find((value) => typeof value === 'function');
    if (onListening) this.once('listening', onListening);
    // Not `listen(port, host)`: that looks the host up first, and the suite reads its port right after `listen(0)`
    this._listen2('127.0.0.1', Number(first), 4, 511);
    return this;
  }
  if (typeof first === 'object' && first !== null && first.port !== undefined && !first.host) {
    return listen.call(this, { ...first, host: '127.0.0.1' }, ...rest);
  }
  return listen.call(this, first, ...rest);
};
