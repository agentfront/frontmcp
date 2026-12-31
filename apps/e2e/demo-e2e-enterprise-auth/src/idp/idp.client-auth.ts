import { createLocalJWKSet, decodeJwt, jwtVerify } from 'jose';

import { IdpError } from './idp.error';
import type { IdpClient } from './idp.types';

const CLIENT_ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const CLIENT_JWT_TYPES = [undefined, 'JWT', 'client-authentication+jwt'];

interface ClientRequest {
  form: URLSearchParams;
  authorization: string | undefined;
  issuer: string;
  clients: Map<string, IdpClient>;
  /** The `jti` of every client assertion seen so far. */
  usedAssertions: Set<string>;
}

/** The client a token request comes from. It must authenticate in exactly the way it is registered for. */
export async function authenticateClient(request: ClientRequest): Promise<IdpClient> {
  const { form, authorization } = request;
  const ways = [authorization, form.get('client_secret'), form.get('client_assertion')];
  if (ways.filter((way) => way !== undefined && way !== null).length > 1) {
    throw new IdpError('invalid_request', 'more than one way to authenticate the client');
  }
  if (form.has('client_assertion')) return clientOfAssertion(request);

  const { clientId, secret } =
    authorization === undefined
      ? { clientId: form.get('client_id') ?? '', secret: form.get('client_secret') ?? undefined }
      : basicCredentials(authorization);
  const client = registered(request, clientId);
  if (client.jwks || client.clientSecret !== secret) throw refused('the client did not authenticate');
  return client;
}

/** The Basic pair, each part form-encoded as RFC 6749, section 2.3.1 says. */
function basicCredentials(authorization: string): { clientId: string; secret: string } {
  const [scheme, credentials = ''] = authorization.split(' ');
  if (scheme.toLowerCase() !== 'basic') throw refused('the client needs HTTP Basic');
  const pair = Buffer.from(credentials, 'base64').toString('utf8');
  const colon = pair.indexOf(':');
  if (colon < 0) throw refused('the Basic credentials have no colon');
  return { clientId: formDecoded(pair.slice(0, colon)), secret: formDecoded(pair.slice(colon + 1)) };
}

function formDecoded(text: string): string {
  try {
    return decodeURIComponent(text.replaceAll('+', ' '));
  } catch {
    throw refused('the Basic credentials are not form-encoded');
  }
}

/** `private_key_jwt` as RFC 10070 tightened it: the only audience is the issuer, and each assertion works once. */
async function clientOfAssertion(request: ClientRequest): Promise<IdpClient> {
  const { form, issuer, usedAssertions } = request;
  if (form.get('client_assertion_type') !== CLIENT_ASSERTION_TYPE) throw refused('unknown client_assertion_type');
  const assertion = form.get('client_assertion') ?? '';
  const clientId = unverifiedSubject(assertion);
  const client = registered(request, clientId);
  if (!client.jwks) throw refused('the client has no registered keys');
  const { payload, protectedHeader } = await jwtVerify(assertion, createLocalJWKSet(client.jwks), {
    issuer: clientId,
    subject: clientId,
    requiredClaims: ['exp', 'iat', 'jti'],
  }).catch(() => {
    throw refused('the client assertion is not valid');
  });
  if (payload.aud !== issuer) throw refused('the only audience of a client assertion is the issuer');
  if (!CLIENT_JWT_TYPES.includes(protectedHeader.typ)) throw refused('the JWT is not a client assertion');
  if (usedAssertions.has(String(payload.jti))) throw refused('the client assertion was used before');
  usedAssertions.add(String(payload.jti));
  return client;
}

function unverifiedSubject(assertion: string): string {
  try {
    return decodeJwt(assertion).sub ?? '';
  } catch {
    throw refused('the client assertion is not a JWT');
  }
}

function registered({ form, clients }: ClientRequest, clientId: string): IdpClient {
  const client = clients.get(clientId);
  if (!client) throw refused('unknown client');
  if (form.has('client_id') && form.get('client_id') !== clientId) {
    throw new IdpError('invalid_request', 'client_id names another client');
  }
  return client;
}

function refused(why: string): IdpError {
  return new IdpError('invalid_client', why, 401);
}
