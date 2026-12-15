/**
 * A remote that accepts Workload Authorization Grants, for the gateway's `remoteAuth: { mode: 'wag' }`: it publishes
 * protected resource and authorization server metadata, redeems a grant at `/token` (Bearer, or DPoP with a proof),
 * and serves `/mcp` by checking the token in its scheme and passing the request to the local MCP server.
 */
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';

import { decodeJwt, decodeProtectedHeader } from 'jose';

import { JWT_BEARER_GRANT_TYPE, verifyDpopProof, WAG_GRANT_PROFILE, WAG_JWT_TYPE } from '@frontmcp/auth';

const port = parseInt(process.env['PORT'] ?? '3120', 10);
const localMcpPort = parseInt(process.env['LOCAL_MCP_PORT'] ?? '3108', 10);
const dpopRequired = process.env['WAG_DPOP_REQUIRED'] === '1';
const base = `http://localhost:${port}`;
const resource = `${base}/mcp`;

interface IssuedToken {
  jkt?: string;
}

const issued = new Map<string, IssuedToken>();
const usedJtis = new Set<string>();
const stats = { tokenRequests: 0, mcpSchemes: {} as Record<string, number>, refusedGrants: 0 };

function sendJson(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  response.end(JSON.stringify(body));
}

async function bodyOf(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function header(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

async function redeem(request: IncomingMessage, response: ServerResponse): Promise<void> {
  stats.tokenRequests += 1;
  const form = new URLSearchParams((await bodyOf(request)).toString('utf8'));
  const assertion = form.get('assertion') ?? '';
  const refuse = (description: string) => {
    stats.refusedGrants += 1;
    sendJson(response, 400, { error: 'invalid_grant', error_description: description });
  };
  if (form.get('grant_type') !== JWT_BEARER_GRANT_TYPE)
    return sendJson(response, 400, { error: 'unsupported_grant_type' });
  if (form.get('resource') !== resource) return sendJson(response, 400, { error: 'invalid_target' });
  if (header(request, 'authorization')) return sendJson(response, 400, { error: 'invalid_request' });
  let claims: ReturnType<typeof decodeJwt>;
  try {
    if (decodeProtectedHeader(assertion).typ !== WAG_JWT_TYPE) return refuse('not a workload authorization grant');
    claims = decodeJwt(assertion);
  } catch {
    return refuse('malformed grant');
  }
  if (claims.aud !== base) return refuse('the grant names another audience');
  if (typeof claims.jti !== 'string' || usedJtis.has(claims.jti)) return refuse('the grant was presented before');
  usedJtis.add(claims.jti);

  const proof = header(request, 'dpop');
  let jkt: string | undefined;
  if (proof) {
    try {
      jkt = (await verifyDpopProof({ proof, method: 'POST', url: `${base}/token` })).jkt;
    } catch {
      return sendJson(response, 400, { error: 'invalid_dpop_proof' });
    }
  } else if (dpopRequired) {
    return sendJson(response, 400, { error: 'invalid_dpop_proof', error_description: 'this server requires DPoP' });
  }
  const accessToken = randomUUID();
  issued.set(accessToken, { jkt });
  sendJson(response, 200, {
    access_token: accessToken,
    token_type: jkt ? 'DPoP' : 'Bearer',
    expires_in: 300,
    scope: '',
  });
}

async function authorized(request: IncomingMessage): Promise<boolean> {
  const [scheme, accessToken] = (header(request, 'authorization') ?? '').split(' ');
  stats.mcpSchemes[scheme || 'none'] = (stats.mcpSchemes[scheme || 'none'] ?? 0) + 1;
  const token = accessToken ? issued.get(accessToken) : undefined;
  if (!token) return false;
  if (!token.jkt) return scheme === 'Bearer' && !dpopRequired;
  const proof = header(request, 'dpop');
  if (scheme !== 'DPoP' || !proof) return false;
  try {
    await verifyDpopProof({
      proof,
      method: request.method ?? 'GET',
      url: `${base}${request.url ?? '/mcp'}`,
      accessToken,
      expectedJkt: token.jkt,
    });
    return true;
  } catch {
    return false;
  }
}

async function forward(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined || ['authorization', 'dpop', 'host', 'content-length', 'connection'].includes(name))
      continue;
    headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  const method = request.method ?? 'GET';
  const body = method === 'GET' || method === 'HEAD' ? undefined : new Uint8Array(await bodyOf(request));
  const upstream = await fetch(`http://localhost:${localMcpPort}/`, { method, headers, body });
  const answer: Record<string, string> = {};
  upstream.headers.forEach((value, name) => {
    if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(name)) answer[name] = value;
  });
  response.writeHead(upstream.status, answer);
  if (!upstream.body) return void response.end();
  Readable.fromWeb(upstream.body as never).pipe(response);
}

const server = createServer((request, response) => {
  const path = (request.url ?? '/').split('?')[0];
  const handle = async () => {
    if (path === '/health') return sendJson(response, 200, { ok: true });
    if (path === '/stats') return sendJson(response, 200, stats);
    if (path === '/.well-known/oauth-protected-resource/mcp' || path === '/.well-known/oauth-protected-resource') {
      return sendJson(response, 200, { resource, authorization_servers: [base] });
    }
    if (path === '/.well-known/oauth-authorization-server') {
      return sendJson(response, 200, {
        issuer: base,
        token_endpoint: `${base}/token`,
        grant_types_supported: [JWT_BEARER_GRANT_TYPE],
        authorization_grant_profiles_supported: [WAG_GRANT_PROFILE],
        dpop_signing_alg_values_supported: ['ES256'],
      });
    }
    if (path === '/token' && request.method === 'POST') return redeem(request, response);
    if (path === '/mcp') {
      if (!(await authorized(request))) {
        const challenge = dpopRequired
          ? 'DPoP algs="ES256"'
          : `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`;
        response.writeHead(401, { 'www-authenticate': challenge });
        return void response.end();
      }
      return forward(request, response);
    }
    response.writeHead(404);
    response.end();
  };
  handle().catch(() => {
    if (!response.headersSent) response.writeHead(502);
    response.end();
  });
});

server.listen(port, () => {
  console.log(`Mock WAG remote listening on ${base}`);
});
