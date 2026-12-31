import type { JSONWebKeySet } from 'jose';

/** A client registered at the identity provider. */
export interface IdpClient {
  clientId: string;
  /** Sent over HTTP Basic or in the body. A client with neither a secret nor `jwks` is public. */
  clientSecret?: string;
  /** Public keys of a client that authenticates with `private_key_jwt`. */
  jwks?: JSONWebKeySet;
  /** Exact redirect addresses; a `*` as the port allows any port. */
  redirectUris?: string[];
  /** The SAML service provider this client is registered as. */
  samlAudience?: string;
  /** Its client id at each resource authorization server, by issuer; `clientId` where none is named. */
  clientIdAt?: Record<string, string>;
}

/** A person who can sign in at the identity provider. */
export interface IdpPerson {
  /** Unique at the provider; two tenants may have a person with the same `sub`. */
  login: string;
  sub: string;
  email?: string;
  name?: string;
  tenant?: string;
  acr?: string;
  amr?: string[];
  /** The NameID of the person's SAML assertions; `email` or `login` without it. */
  samlNameId?: string;
  /** More claims for the tokens of this person's sign-ins. */
  signInClaims?: Record<string, unknown>;
  /** More claims for this person's ID-JAGs, such as `sub_id`, `aud_sub`, `aud_tenant` or `act`. */
  idJagClaims?: Record<string, unknown>;
}

/** What an administrator allows: these people may use this client at that authorization server, with these scopes. */
export interface IdpRule {
  clientId: string;
  /** The issuer of the resource authorization server. */
  audience: string;
  /** The only resource the rule covers; every resource without it. */
  resource?: string;
  /** Logins; everyone without it. */
  people?: string[];
  scopes: string[];
  /** Refuse with this OAuth error, such as `insufficient_user_authentication`. */
  refuse?: string;
}

export type IdpEndpoint = 'metadata' | 'jwks' | 'authorize' | 'token' | 'userinfo';

export type IdpFault =
  /** No answer at all. */
  | 'slow'
  /** An answer that begins and never ends. */
  | 'stalled'
  /** The right answer with 32 MB of padding. */
  | 'huge'
  /** 307 to `localhost`, another origin, where `IdentityProvider.elsewhere` keeps what arrives. */
  | 'redirect'
  /** 503 with an OAuth error. */
  | 'unavailable'
  /** The connection is closed without an answer. */
  | 'down'
  /** The metadata's `issuer`, or the `iss` of an ID-JAG. */
  | 'wrong-issuer'
  | 'wrong-audience'
  | 'wrong-client'
  | 'wrong-resource'
  /** The `typ` header of an ID-JAG. */
  | 'wrong-type'
  /** An ID-JAG signed with a key the provider does not publish. */
  | 'wrong-key'
  | 'expired'
  /** `token_type: Bearer` in the answer to a token exchange. */
  | 'wrong-token-type'
  /** Another `issued_token_type` in the answer to a token exchange. */
  | 'wrong-issued-token-type';

/** A request the provider received. */
export interface IdpRequest {
  endpoint: IdpEndpoint;
  method: string;
  params: URLSearchParams;
  authorization?: string;
}

export interface SignedIn {
  idToken: string;
  accessToken: string;
  /** Only with the scope `offline_access`. */
  refreshToken?: string;
  scope: string;
}

export interface IdentityProviderOptions {
  clients: IdpClient[];
  people: IdpPerson[];
  rules?: IdpRule[];
  /** A free port when absent. */
  port?: number;
  /** Signs everything the provider issues; ES256 by default. */
  alg?: 'ES256' | 'RS256';
  /** How long an ID token lives, in seconds; an hour by default. */
  idTokenSeconds?: number;
  /** How long an ID-JAG lives, in seconds; five minutes by default. */
  idJagSeconds?: number;
  /** Serve `POST /test/<method>` with a JSON list of arguments, for a provider that runs in a process of its own. */
  remoteControl?: boolean;
}
