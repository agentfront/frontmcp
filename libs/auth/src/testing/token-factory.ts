/**
 * @file token-factory.ts
 * @description JWT token factory for testing authentication
 */

import { exportJWK, generateKeyPair, SignJWT, type JWK, type JWTPayload } from 'jose';

import { issuingServerClaim } from '../utils/issuing-server.utils';

// ═══════════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════════

export interface CreateTokenOptions {
  /** Subject (user ID) - required */
  sub: string;
  /** Issuer URL */
  iss?: string;
  /** Audience */
  aud?: string | string[];
  /** OAuth scopes */
  scopes?: string[];
  /** Lifetime in seconds (default: 3600); the token is valid for at least this long */
  exp?: number;
  /** Additional custom claims */
  claims?: Record<string, unknown>;
}

export interface TokenFactoryOptions {
  /** Default issuer URL */
  issuer?: string;
  /** Default audience */
  audience?: string;
  /**
   * When set, tokens are HS256-signed with this shared secret instead of an
   * auto-generated RSA key (the default RS256 + JWKS behaviour). Use this for
   * GATEWAY-mode servers (auth.mode public/local/orchestrated) that verify
   * tokens against their own `JWT_SECRET` — sign with the same secret so the
   * minted tokens are genuinely cryptographically valid (not just decodable).
   *
   * Leave unset for TRANSPARENT mode, where the server verifies against the
   * provider's published JWKS (RS256).
   */
  hmacSecret?: string;
  /**
   * The `info.name` of the gateway-mode server under test. Its tokens name it (`frontmcp_server`), and it accepts only
   * tokens that do, unless it sets `local.issuer` (`issuer` in public mode).
   */
  serverName?: string;
}

// Type for crypto key
type CryptoKeyLike = CryptoKey | Uint8Array;

// ═══════════════════════════════════════════════════════════════════
// TOKEN FACTORY CLASS
// ═══════════════════════════════════════════════════════════════════

/**
 * Factory for creating JWT tokens for testing
 *
 * @example
 * ```typescript
 * const factory = new TestTokenFactory();
 *
 * // Create a token with claims
 * const token = await factory.createTestToken({
 *   sub: 'user-123',
 *   scopes: ['read', 'write'],
 * });
 *
 * // Create convenience tokens
 * const adminToken = await factory.createAdminToken();
 * const userToken = await factory.createUserToken();
 * ```
 */
export class TestTokenFactory {
  private readonly issuer: string;
  private readonly audience: string;
  /** The claim naming the server the tokens are for: none without `serverName`. */
  private readonly serverClaim: Record<string, string>;
  private privateKey: CryptoKeyLike | null = null;
  private publicKey: CryptoKeyLike | null = null;
  private jwk: JWK | null = null;
  private keysReady: Promise<void> | undefined;
  private keyId: string;
  /** HS256 shared secret (gateway mode). Null → RS256 + JWKS (default). */
  private readonly hmacSecret: Uint8Array | null;

  constructor(options: TokenFactoryOptions = {}) {
    this.issuer = options.issuer ?? 'https://test.frontmcp.local';
    this.audience = options.audience ?? 'frontmcp-test';
    this.serverClaim = issuingServerClaim(options.serverName);
    this.keyId = `test-key-${Date.now()}`;
    this.hmacSecret = options.hmacSecret ? new TextEncoder().encode(options.hmacSecret) : null;
  }

  /** True when this factory signs HS256 with a shared secret (gateway mode). */
  private get isHmac(): boolean {
    return this.hmacSecret !== null;
  }

  /** The JWS `alg` this factory signs with. */
  private get alg(): 'HS256' | 'RS256' {
    return this.isHmac ? 'HS256' : 'RS256';
  }

  /**
   * The signing key: the shared HMAC secret in gateway mode, otherwise the
   * generated RSA private key (lazily created via ensureKeys()).
   */
  private signingKey(): CryptoKeyLike {
    if (this.hmacSecret) return this.hmacSecret;
    if (!this.privateKey) {
      throw new Error('Private key not initialized');
    }
    return this.privateKey;
  }

  /**
   * Initialize the key pair (called automatically on first use). No-op in HS256
   * mode — there is no asymmetric keypair, just the shared secret.
   */
  private async ensureKeys(): Promise<void> {
    if (this.isHmac) return;
    // Concurrent first callers share one generation, so every token is signed with the key the JWKS publishes
    this.keysReady ??= this.generateKeys().catch((error: unknown) => {
      this.keysReady = undefined;
      throw error;
    });
    await this.keysReady;
  }

  /** Generate the RSA key pair and its public JWK. */
  private async generateKeys(): Promise<void> {
    // Generate RSA key pair
    const { publicKey, privateKey } = await generateKeyPair('RS256', {
      extractable: true,
    });

    this.privateKey = privateKey;
    this.publicKey = publicKey;

    // Export public key as JWK
    this.jwk = await exportJWK(publicKey);
    this.jwk.kid = this.keyId;
    this.jwk.use = 'sig';
    this.jwk.alg = 'RS256';
  }

  /**
   * Create a JWT token with the specified claims
   */
  async createTestToken(options: CreateTokenOptions): Promise<string> {
    await this.ensureKeys();

    // `iat` is whole seconds rounded down; `exp` counts from the next whole second so the token
    // lives at least `exp` seconds — `exp: 1` must not be able to expire before its first use.
    const nowMs = Date.now();
    const iat = Math.floor(nowMs / 1000);
    const exp = options.exp ?? 3600;

    const payload: JWTPayload = {
      iss: options.iss ?? this.issuer,
      sub: options.sub,
      aud: options.aud ?? this.audience,
      iat,
      exp: Math.ceil(nowMs / 1000) + exp,
      scope: options.scopes?.join(' '),
      ...this.serverClaim,
      ...options.claims,
    };

    const header = this.isHmac ? { alg: this.alg, typ: 'JWT' } : { alg: this.alg, kid: this.keyId };
    const token = await new SignJWT(payload).setProtectedHeader(header).sign(this.signingKey());

    return token;
  }

  /**
   * Create an admin token with full access
   */
  async createAdminToken(sub = 'admin-001'): Promise<string> {
    return this.createTestToken({
      sub,
      scopes: ['admin:*', 'read', 'write', 'delete'],
      claims: {
        email: 'admin@test.local',
        name: 'Test Admin',
        role: 'admin',
      },
    });
  }

  /**
   * Create a regular user token
   */
  async createUserToken(sub = 'user-001', scopes = ['read', 'write']): Promise<string> {
    return this.createTestToken({
      sub,
      scopes,
      claims: {
        email: 'user@test.local',
        name: 'Test User',
        role: 'user',
      },
    });
  }

  /**
   * Create an anonymous user token: its `sub` is `anon:<timestamp>`, the namespace FrontMCP keeps for the
   * callers it serves without a token. A transparent-mode server serves it as an anonymous caller only with
   * `allowAnonymous: true`, and answers 401 otherwise.
   */
  async createAnonymousToken(expiresIn?: number): Promise<string> {
    return this.createTestToken({
      sub: `anon:${Date.now()}`,
      scopes: ['anonymous'],
      exp: expiresIn,
      claims: {
        name: 'Anonymous',
        role: 'anonymous',
      },
    });
  }

  /**
   * Create an expired token (for testing token expiration)
   */
  async createExpiredToken(options: Pick<CreateTokenOptions, 'sub'>): Promise<string> {
    await this.ensureKeys();

    const now = Math.floor(Date.now() / 1000);

    const payload: JWTPayload = {
      iss: this.issuer,
      sub: options.sub,
      aud: this.audience,
      iat: now - 7200, // 2 hours ago
      exp: now - 3600, // Expired 1 hour ago
      ...this.serverClaim,
    };

    const header = this.isHmac ? { alg: this.alg, typ: 'JWT' } : { alg: this.alg, kid: this.keyId };
    const token = await new SignJWT(payload).setProtectedHeader(header).sign(this.signingKey());

    return token;
  }

  /**
   * Create a token with an invalid signature (for testing signature validation)
   */
  createTokenWithInvalidSignature(options: Pick<CreateTokenOptions, 'sub'>): string {
    const now = Math.floor(Date.now() / 1000);

    // Create a fake JWT with an invalid signature. The header alg matches the
    // factory's signing alg so the only thing wrong is the signature itself.
    const headerObj = this.isHmac ? { alg: this.alg, typ: 'JWT' } : { alg: this.alg, kid: this.keyId };
    const header = Buffer.from(JSON.stringify(headerObj)).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        iss: this.issuer,
        sub: options.sub,
        aud: this.audience,
        iat: now,
        exp: now + 3600,
        ...this.serverClaim,
      }),
    ).toString('base64url');

    // Invalid signature (just random bytes)
    const signature = Buffer.from('invalid-signature-' + Date.now()).toString('base64url');

    return `${header}.${payload}.${signature}`;
  }

  /**
   * Get the public JWKS for verifying tokens.
   *
   * Only meaningful in RS256 mode — HS256 (gateway) tokens are verified against
   * the shared secret, not a published public key, so there is no JWKS to serve.
   */
  async getPublicJwks(): Promise<{ keys: JWK[] }> {
    if (this.isHmac) {
      throw new Error('getPublicJwks() is not available in HS256 mode (gateway tokens use a shared secret)');
    }
    await this.ensureKeys();
    if (!this.jwk) {
      throw new Error('JWK not initialized');
    }
    return {
      keys: [this.jwk],
    };
  }

  /**
   * Get the issuer URL
   */
  getIssuer(): string {
    return this.issuer;
  }

  /**
   * Get the audience
   */
  getAudience(): string {
    return this.audience;
  }
}
