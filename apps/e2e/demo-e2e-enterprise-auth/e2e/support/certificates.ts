import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

interface Ca {
  certPath: string;
  keyPath: string;
}

/** A certificate authority of its own, whose files are in `folder`. */
export function makeCa(folder: string, name: string): Ca {
  const certPath = join(folder, `${name}.pem`);
  const keyPath = join(folder, `${name}-key.pem`);
  openssl([
    'req',
    '-x509',
    '-sha256',
    ...EC_KEY,
    '-keyout',
    keyPath,
    '-out',
    certPath,
    '-days',
    '1',
    '-subj',
    `/CN=${name}`,
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-addext',
    'keyUsage=critical,keyCertSign',
  ]);
  return { certPath, keyPath };
}

/** A server certificate of `ca` for these hostnames. */
export function makeLeaf(folder: string, name: string, ca: Ca, hostnames: string[]): { key: Buffer; cert: Buffer } {
  const keyPath = join(folder, `${name}-key.pem`);
  const requestPath = join(folder, `${name}.csr`);
  const certPath = join(folder, `${name}.pem`);
  const extensionsPath = join(folder, `${name}.ext`);
  openssl(['req', ...EC_KEY, '-keyout', keyPath, '-out', requestPath, '-subj', `/CN=${hostnames[0]}`]);
  const altNames = hostnames.map((hostname) => `DNS:${hostname}`).join(',');
  writeFileSync(extensionsPath, `subjectAltName=${altNames}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`);
  openssl([
    'x509',
    '-req',
    '-sha256',
    '-in',
    requestPath,
    '-CA',
    ca.certPath,
    '-CAkey',
    ca.keyPath,
    '-set_serial',
    String(Date.now()),
    '-out',
    certPath,
    '-days',
    '1',
    '-extfile',
    extensionsPath,
  ]);
  return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
}

const EC_KEY = [
  '-newkey',
  'ec',
  '-pkeyopt',
  'ec_paramgen_curve:prime256v1',
  // LibreSSL writes the curve out otherwise, and Node refuses such a key
  '-pkeyopt',
  'ec_param_enc:named_curve',
  '-nodes',
];

function openssl(args: string[]): void {
  execFileSync('openssl', args, { stdio: 'pipe' });
}
