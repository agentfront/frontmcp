/**
 * OAuth helper for CLI executables.
 * Generates runtime module code for OAuth login/logout flows:
 * PKCE S256, ephemeral callback server, browser launch, token exchange.
 */

/**
 * Generate the oauth-helper runtime module source for embedding in CLI bundle.
 */
export function generateOAuthHelperSource(appName: string): string {
  return `
'use strict';

var crypto = require('crypto');
var http = require('http');
var url = require('url');
var childProcess = require('child_process');
var net = require('net');
var fs = require('fs');
var os = require('os');

var APP_NAME = ${JSON.stringify(appName)};

function findAvailablePort(startPort, endPort) {
  return new Promise(function(resolve, reject) {
    var port = startPort;
    function tryPort() {
      if (port > endPort) {
        reject(new Error('No available port in range ' + startPort + '-' + endPort));
        return;
      }
      var server = net.createServer();
      server.once('error', function() { port++; tryPort(); });
      server.once('listening', function() { server.close(function() { resolve(port); }); });
      server.listen(port, '127.0.0.1');
    }
    tryPort();
  });
}

function generateCodeVerifier() {
  return crypto.randomBytes(32).toString('base64url');
}

function generateCodeChallenge(verifier) {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

// What a token endpoint may send, and how long it may take
var MAX_TOKEN_RESPONSE = 1048576;
var TOKEN_REQUEST_TIMEOUT = 30000;

function printable(value) {
  return String(value).replace(/[^\\x20-\\x7e]/g, '').slice(0, 200);
}

function hexOf(value, length) {
  return Number(value).toString(16).toUpperCase().padStart(length, '0');
}

// The text of a system file, empty where there is none for this CLI; throws while it is out of file handles
function textOf(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (['EMFILE', 'ENFILE', 'ENOMEM', 'ENOBUFS'].indexOf(e.code) !== -1) throw e;
    return '';
  }
}

// One end of an IPv4 connection as /proc/net/tcp6 writes it, as a mapped address whose words are in the machine's byte
// order. The callback server listens on 127.0.0.1, so it has no other connections.
function endOf(address, port) {
  var bytes = [0, 0, 255, 255].concat(String(address).replace(/^::ffff:/i, '').split('.').map(Number));
  var words = [bytes.slice(0, 4), bytes.slice(4)];
  if (os.endianness() === 'LE') words.forEach(function(word) { word.reverse(); });
  var hex = [].concat.apply([], words).map(function(byte) { return hexOf(byte, 2); }).join('');
  return '0000000000000000' + hex + ':' + hexOf(port, 4);
}

// An end that /proc/net/tcp lists, as /proc/net/tcp6 would
function mapped(end) {
  return end.indexOf(':') === 8 ? endOf('0.0.0.0', 0).slice(0, 24) + end : end;
}

// Tells answer whether Linux shows that a loopback connection is another user's. Root's count as the user's own, as a
// forwarder's may be, and so do those of the user who signed in to the machine or ran the CLI with sudo. False where that
// does not tell: no table or no such connection in five whole reads of it over 200 ms (the kernel does not write it in
// one piece), or a CLI of root that does not know who signed in. As in @frontmcp/auth/native.
function isFromAnotherUser(socket, answer) {
  if (process.platform !== 'linux' || !process.getuid) return answer(false);
  var user = process.getuid();
  var peer = endOf(socket.remoteAddress, socket.remotePort);
  var listener = endOf(socket.localAddress, socket.localPort);
  var reads = 0;
  function read() {
    var people, rows;
    try {
      people = [process.env.SUDO_UID, textOf('/proc/self/loginuid').trim()]
        .filter(Boolean).map(Number).filter(function(id) { return id !== 0 && id !== 4294967295; });
      rows = (textOf('/proc/net/tcp') + '\\n' + textOf('/proc/net/tcp6')).split('\\n')
        .map(function(line) { return line.trim().split(/\\s+/); })
        .filter(function(fields) { return mapped(String(fields[1])) === peer && mapped(String(fields[2])) === listener; });
    } catch (e) {
      return answer(true);
    }
    if (user === 0 && people.length === 0) return answer(false);
    var row = rows.find(function(fields) { return fields[3] === '01'; }) || rows[0];
    if (!row) return ++reads < 5 ? setTimeout(read, 50) : answer(false);
    var owner = Number(row[7]);
    // A connection that its client closed is listed as root's
    answer(owner === 0 ? row[3] !== '01' : [user].concat(people).indexOf(owner) === -1);
  }
  read();
}

var ANOTHER_USER = 'A browser that runs as another user of this machine was refused. Use a browser of the user who runs '
  + 'the login, or run the login with --no-browser and open the URL it prints.';

var OPENED_ELSEWHERE = 'The page of this login was opened elsewhere before, so the login has ended. Start it again; with '
  + '--no-browser it prints the URL to open.';

// With pageUrl, /open sends the browser on to it, once: a second request for it ends the login, whose page somebody else
// may have then. With anyUser, the callback is taken from every user of the machine,
// for a URL that the user carried to a browser; it has to have the state either way.
function startCallbackServer(port, timeoutMs, expectedState, pageUrl, anyUser) {
  return new Promise(function(resolve, reject) {
    var timer = setTimeout(function() {
      server.close();
      reject(new Error('OAuth callback timed out after ' + (timeoutMs / 1000) + 's'));
    }, timeoutMs);

    var refused = false;
    var opened = false;
    var server = http.createServer(function(req, res) {
      if (anyUser) return answer(req, res, false);
      isFromAnotherUser(req.socket, function(isAnotherUser) { answer(req, res, isAnotherUser); });
    });

    function answer(req, res, isAnotherUser) {
      if (isAnotherUser) {
        res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'Connection': 'close' });
        res.end('<html><body><h2>Sign-in refused</h2><p>' + ANOTHER_USER + '</p></body></html>');
        if (!refused) console.error(ANOTHER_USER);
        refused = true;
        return;
      }
      var parsed = url.parse(req.url, true);
      if (parsed.pathname === '/open' && pageUrl !== undefined) {
        // Who hung up meanwhile gets nothing, and has not opened the page
        if (req.socket.destroyed) return;
        if (opened) {
          clearTimeout(timer);
          res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Connection': 'close' });
          res.end('<html><body><h2>Sign-in ended</h2><p>' + OPENED_ELSEWHERE + '</p></body></html>');
          server.close();
          reject(new Error(OPENED_ELSEWHERE));
          return;
        }
        opened = true;
        res.writeHead(302, { 'Location': pageUrl, 'Cache-Control': 'no-store', 'Connection': 'close' });
        res.end();
        return;
      }
      if (parsed.pathname !== '/callback') {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      var code = parsed.query.code;
      var state = parsed.query.state;
      var error = parsed.query.error;

      // A callback for another sign-in is answered and the login keeps waiting for its own
      if (expectedState !== undefined && state !== expectedState) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><body><h2>Authentication Failed</h2><p>This page does not belong to the sign-in in progress.</p></body></html>');
        return;
      }

      clearTimeout(timer);

      if (error) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><body><h2>Authentication Failed</h2><p>The authorization server refused the sign-in. See the terminal for details.</p><p>You can close this window.</p></body></html>');
        server.close();
        reject(new Error('OAuth error: ' + printable(error)));
        return;
      }

      if (!code) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body><h2>Authentication Failed</h2><p>No authorization code received.</p><p>You can close this window.</p></body></html>');
        server.close();
        reject(new Error('No authorization code received'));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body><h2>Authentication Successful</h2><p>You can close this window and return to the terminal.</p></body></html>');
      server.close();
      resolve({ code: code, state: state });
    }

    server.on('error', function(error) {
      clearTimeout(timer);
      reject(error);
    });
    server.listen(port, '127.0.0.1');
  });
}

function exchangeCodeForToken(serverUrl, code, codeVerifier, redirectUri, clientId) {
  return new Promise(function(resolve, reject) {
    var tokenUrl = serverUrl.replace(/\\/$/, '') + '/oauth/token';
    var parsed = url.parse(tokenUrl);
    var body = 'grant_type=authorization_code'
      + '&code=' + encodeURIComponent(code)
      + '&redirect_uri=' + encodeURIComponent(redirectUri)
      + '&client_id=' + encodeURIComponent(clientId)
      + '&code_verifier=' + encodeURIComponent(codeVerifier);

    var options = {
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.path,
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body)
      }
    };

    var proto = parsed.protocol === 'https:' ? require('https') : http;
    var req = proto.request(options, function(res) {
      var data = '';
      res.on('error', reject);
      res.on('data', function(chunk) {
        data += chunk;
        if (data.length > MAX_TOKEN_RESPONSE) req.destroy(new Error('The token response is too large'));
      });
      res.on('end', function() {
        try {
          var json = JSON.parse(data);
          if (json.error) {
            reject(new Error('Token exchange failed: ' + printable(json.error_description || json.error)));
          } else {
            resolve(json);
          }
        } catch (e) {
          reject(new Error('Invalid token response'));
        }
      });
    });
    var timer = setTimeout(function() {
      req.destroy(new Error('The token endpoint did not answer within ' + TOKEN_REQUEST_TIMEOUT / 1000 + 's'));
    }, TOKEN_REQUEST_TIMEOUT);
    req.on('close', function() { clearTimeout(timer); });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function assertBrowserUrl(targetUrl) {
  var protocol = '';
  try {
    protocol = new URL(targetUrl).protocol;
  } catch (e) {
    // not a URL
  }
  if (protocol !== 'https:' && protocol !== 'http:') {
    throw new Error('Only http and https URLs can be opened in the browser: ' + targetUrl);
  }
}

// Started without a shell, so the URL reaches the launcher as one argument
function openBrowser(targetUrl) {
  assertBrowserUrl(targetUrl);
  var platform = process.platform;
  var cmd, args;
  if (platform === 'darwin') {
    cmd = 'open';
    args = [targetUrl];
  } else if (platform === 'win32') {
    cmd = 'rundll32';
    args = ['url.dll,FileProtocolHandler', targetUrl];
  } else {
    cmd = 'xdg-open';
    args = [targetUrl];
  }
  launch(cmd, args);
}

function launch(cmd, args, input) {
  var stdio = input === undefined ? 'ignore' : ['pipe', 'ignore', 'ignore'];
  var child = childProcess.spawn(cmd, args, { detached: true, stdio: stdio });
  child.on('error', function() {});
  if (input !== undefined) {
    child.stdin.on('error', function() {});
    child.stdin.end(input);
  }
  child.unref();
}

// Opens the login page without its state on a command line, which macOS and Linux show to every user of the machine:
// osascript reads the URL from its input, and xdg-open gets a URL of the callback server that sends the browser on
function openLoginPage(pageUrl, openUrl) {
  assertBrowserUrl(pageUrl);
  if (process.platform === 'darwin') {
    var quoted = new URL(pageUrl).href.replace(/[\\\\"]/g, '\\\\$&');
    launch('osascript', ['-'], 'open location "' + quoted + '"\\n');
  } else if (process.platform === 'win32') {
    openBrowser(pageUrl);
  } else {
    openBrowser(openUrl);
  }
}

async function startOAuthLogin(options) {
  var serverUrl = options.serverUrl;
  var clientId = options.clientId || APP_NAME;
  var scope = options.scope || '';
  var portStart = options.portStart || 17830;
  var portEnd = options.portEnd || 17850;
  var timeout = options.timeout || 120000;
  var noBrowser = options.noBrowser || false;
  assertBrowserUrl(serverUrl);

  var port = await findAvailablePort(portStart, portEnd);
  var redirectUri = 'http://127.0.0.1:' + port + '/callback';

  var verifier = generateCodeVerifier();
  var challenge = generateCodeChallenge(verifier);
  var state = crypto.randomBytes(16).toString('hex');

  var authorizeUrl = serverUrl.replace(/\\/$/, '') + '/oauth/authorize'
    + '?response_type=code'
    + '&client_id=' + encodeURIComponent(clientId)
    + '&redirect_uri=' + encodeURIComponent(redirectUri)
    + '&code_challenge=' + encodeURIComponent(challenge)
    + '&code_challenge_method=S256'
    + '&state=' + encodeURIComponent(state)
    + (scope ? '&scope=' + encodeURIComponent(scope) : '');

  // Only where a launcher gets a URL of the callback server: on the other platforms it could not tell who asks for it
  var opensByServer = !noBrowser && process.platform !== 'darwin' && process.platform !== 'win32';
  var callbackPromise = startCallbackServer(port, timeout, state, opensByServer ? authorizeUrl : undefined, noBrowser);
  callbackPromise.catch(function() {});

  if (noBrowser) {
    console.log('Open this URL in your browser:\\n');
    console.log('  ' + authorizeUrl + '\\n');
  } else {
    console.log('Opening browser for authentication...');
    openLoginPage(authorizeUrl, 'http://127.0.0.1:' + port + '/open');
    console.log('If the browser did not open, visit:\\n  ' + authorizeUrl + '\\n');
  }
  console.log('Waiting for callback on port ' + port + '...');

  var callback = await callbackPromise;

  if (callback.state !== state) {
    throw new Error('OAuth state mismatch — possible CSRF attack');
  }

  console.log('Authorization code received. Exchanging for token...');
  var tokenResponse = await exchangeCodeForToken(serverUrl, callback.code, verifier, redirectUri, clientId);

  return {
    token: tokenResponse.access_token,
    refreshToken: tokenResponse.refresh_token,
    expiresAt: tokenResponse.expires_in
      ? new Date(Date.now() + tokenResponse.expires_in * 1000).toISOString()
      : undefined,
    user: tokenResponse.user || undefined,
    metadata: { scope: scope, serverUrl: serverUrl }
  };
}

function claimsOf(token) {
  try {
    return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8')) || {};
  } catch (e) {
    return {};
  }
}

function escapedName(value) {
  if (typeof value !== 'string') return '';
  return value.slice(0, 200).replace(/[^\\x20-\\x7e]/g, function(character) {
    return '\\\\u' + character.charCodeAt(0).toString(16).padStart(4, '0');
  });
}

// The account that a stored credential names, for the person to compare: the ID token's, else the access token's
function describeAccount(credential) {
  var metadata = credential.metadata || {};
  var nativeTokens = metadata.nativeTokens || {};
  var identities = [claimsOf(nativeTokens.idToken), claimsOf(credential.token), credential.user || {}];
  var names = identities.map(function(identity) {
    var email = escapedName(identity.email);
    var subject = escapedName(identity.sub);
    return email && subject ? email + ' (' + subject + ')' : email || subject;
  });
  var account = names.find(Boolean);
  var server = metadata.serverUrl;
  return account
    ? 'Signed in as ' + account + ' at ' + server
    : 'Signed in at ' + server + '. The token does not name its account.';
}

module.exports = {
  findAvailablePort: findAvailablePort,
  generateCodeVerifier: generateCodeVerifier,
  generateCodeChallenge: generateCodeChallenge,
  startCallbackServer: startCallbackServer,
  exchangeCodeForToken: exchangeCodeForToken,
  openBrowser: openBrowser,
  describeAccount: describeAccount,
  startOAuthLogin: startOAuthLogin
};
`.trim();
}
