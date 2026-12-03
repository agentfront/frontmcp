/**
 * Credential store for CLI executables.
 * Generates runtime module code that keeps each session's credential in an owner-only file, encrypted with a random
 * key: on macOS the key is kept in the Keychain, elsewhere in an owner-only file of its own.
 */

export interface CredentialBlob {
  token: string;
  refreshToken?: string;
  expiresAt?: string;
  user?: string;
  metadata?: Record<string, unknown>;
}

export interface CredentialStore {
  get(session: string): Promise<CredentialBlob | null>;
  set(session: string, blob: CredentialBlob): Promise<void>;
  delete(session: string): Promise<boolean>;
  list(): Promise<string[]>;
}

/**
 * Generate the credential-store runtime module source for embedding in CLI bundle.
 */
export function generateCredentialStoreSource(appName: string): string {
  return `
'use strict';

var crypto = require('crypto');
var os = require('os');
var path = require('path');
var fs = require('fs');
var childProcess = require('child_process');

var APP_NAME = ${JSON.stringify(appName)};
var APP_DIR = path.join(os.homedir(), '.frontmcp', 'apps', APP_NAME);
var CRED_DIR = path.join(APP_DIR, 'credentials');
var KEY_FILE = path.join(APP_DIR, 'credential.key');
var KEYCHAIN_SERVICE = 'frontmcp.' + APP_NAME;
var KEYCHAIN_KEY_SERVICE = KEYCHAIN_SERVICE + '.credential-key';

function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

function runCmd(cmd, args, input) {
  return new Promise(function(resolve, reject) {
    var proc = childProcess.spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    var stdout = '';
    var stderr = '';
    proc.stdout.on('data', function(d) { stdout += d; });
    proc.stderr.on('data', function(d) { stderr += d; });
    if (input) { proc.stdin.write(input); proc.stdin.end(); }
    proc.on('close', function(code) {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(stderr.trim() || 'Command failed: ' + cmd + ' ' + args.join(' ')));
    });
  });
}

// A value of a \`security -i\` command line, which reads the value from stdin rather than from its arguments.
function securityArg(value) {
  return '"' + String(value).replace(/["\\\\]/g, '\\\\$&') + '"';
}

// The key of credentials an earlier build wrote; they are moved to the random key when read.
function legacyKey() {
  return crypto.createHash('sha256').update(APP_NAME + ':' + os.hostname()).digest();
}

function encryptBlob(data, key) {
  var iv = crypto.randomBytes(12);
  var cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  var encrypted = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
  var tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString('base64');
}

function decryptBlob(encoded, key) {
  var buf = Buffer.from(encoded, 'base64');
  var iv = buf.subarray(0, 12);
  var tag = buf.subarray(12, 28);
  var encrypted = buf.subarray(28);
  // A truncated blob would leave a shorter tag, which Node accepts unless the length is pinned.
  var decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  decipher.setAuthTag(tag);
  var decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return JSON.parse(decrypted.toString('utf8'));
}

function tryDecrypt(encoded, key) {
  if (!encoded || !key) return null;
  try { return decryptBlob(encoded, key); } catch (_) { return null; }
}

// Where the random key is kept: an owner-only file, created once.
var FileKey = {
  read: async function() {
    try { return fs.readFileSync(KEY_FILE, 'utf8').trim() || null; } catch (_) { return null; }
  },
  create: async function(encoded) {
    ensurePrivateDir(APP_DIR);
    try {
      fs.writeFileSync(KEY_FILE, encoded, { mode: 0o600, flag: 'wx' });
      return true;
    } catch (err) {
      if (err && err.code === 'EEXIST') return false;
      throw err;
    }
  }
};

// On macOS the random key is kept in the Keychain, added once.
var KeychainKey = {
  read: async function() {
    try {
      return (await runCmd('security', ['find-generic-password', '-s', KEYCHAIN_KEY_SERVICE, '-a', APP_NAME, '-w'])) || null;
    } catch (_) { return null; }
  },
  create: async function(encoded) {
    var line = 'add-generic-password -s ' + securityArg(KEYCHAIN_KEY_SERVICE) + ' -a ' + securityArg(APP_NAME) +
      ' -w ' + securityArg(encoded) + '\\n';
    try { await runCmd('security', ['-i'], line); return true; } catch (_) { return false; }
  }
};

// Sessions a version before the random key kept in the Keychain.
async function legacyKeychainSessions() {
  try {
    var out = await runCmd('security', ['dump-keychain']);
    var matches = [];
    var re = new RegExp('"svce"<blob>="frontmcp\\\\.' + APP_NAME.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&') + '"[\\\\s\\\\S]*?"acct"<blob>="([^"]*)"', 'g');
    var m; while ((m = re.exec(out)) !== null) { matches.push(m[1]); }
    return matches;
  } catch (_) { return []; }
}

async function removeLegacyKeychainItem(session) {
  try {
    await runCmd('security', ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', session]);
    return true;
  } catch (_) { return false; }
}

// One owner-only file per session under CRED_DIR, encrypted with the random key the key source keeps.
function encryptedFileStore(keySource, keychainLegacy) {
  var cachedKey = null;
  async function credentialKey(create) {
    if (cachedKey) return cachedKey;
    var encoded = await keySource.read();
    if (!encoded && create) {
      var fresh = crypto.randomBytes(32).toString('base64');
      encoded = (await keySource.create(fresh)) ? fresh : await keySource.read();
    }
    var key = encoded ? Buffer.from(encoded, 'base64') : null;
    if (key && key.length !== 32) throw new Error('The credential key of ' + APP_NAME + ' is damaged: remove it and log in again');
    if (key) cachedKey = key;
    return key;
  }
  function filePath(session) { return path.join(CRED_DIR, session + '.enc'); }
  var store = {
    get: async function(session) {
      var encoded = null;
      try { encoded = fs.readFileSync(filePath(session), 'utf8'); } catch (_) { /* none */ }
      var key = await credentialKey(false).catch(function() { return null; });
      var blob = tryDecrypt(encoded, key);
      if (blob) return blob;
      var fromKeychain = !encoded && keychainLegacy;
      var legacy = fromKeychain
        ? await runCmd('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', session, '-w']).catch(function() { return null; })
        : encoded;
      blob = tryDecrypt(legacy, legacyKey());
      if (!blob) return null;
      await store.set(session, blob);
      if (fromKeychain) await removeLegacyKeychainItem(session);
      return blob;
    },
    set: async function(session, blob) {
      var key = await credentialKey(true);
      if (!key) throw new Error('Could not keep the credential key of ' + APP_NAME);
      ensurePrivateDir(CRED_DIR);
      fs.writeFileSync(filePath(session), encryptBlob(blob, key), { mode: 0o600 });
    },
    delete: async function(session) {
      var removed = false;
      try { fs.unlinkSync(filePath(session)); removed = true; } catch (_) { /* none */ }
      if (keychainLegacy && (await removeLegacyKeychainItem(session))) removed = true;
      return removed;
    },
    list: async function() {
      var names = [];
      try {
        names = fs.readdirSync(CRED_DIR)
          .filter(function(f) { return f.endsWith('.enc'); })
          .map(function(f) { return f.replace(/\\.enc$/, ''); });
      } catch (_) { /* none */ }
      if (keychainLegacy) names = names.concat(await legacyKeychainSessions());
      return [...new Set(names)];
    }
  };
  return store;
}

var KeychainStore = encryptedFileStore(KeychainKey, true);
var FileStore = encryptedFileStore(FileKey, false);

function createCredentialStore() {
  if (process.platform === 'darwin') {
    return KeychainStore;
  }
  return FileStore;
}

module.exports = { createCredentialStore, encryptBlob, decryptBlob };
`.trim();
}
