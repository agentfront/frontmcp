import type { CompactJWSHeaderParameters, FlattenedJWSInput, JSONWebKeySet, JWK, JWTVerifyGetKey } from 'jose';

import { loadJose } from '../../jwks/jose.loader';
import { type WagEntryContext } from './wag.config';
import {
  WAG_DEFAULT_ALGORITHMS,
  WAG_KEY_SET_MAX_AGE_MS,
  WAG_METADATA_MAX_AGE_MS,
  WAG_SIGNING_ALGORITHMS,
  WAG_UNKNOWN_KID_COOLDOWN_MS,
} from './wag.constants';
import { discoverWagJwksUri, fetchWagKeySet, type WagFetchDeps, type WagFetchScope } from './wag.fetcher';
import { WagError } from './wag.refusals';
import type { WagEntryOptions } from './wag.types';

type VerifyKey = Awaited<ReturnType<JWTVerifyGetKey>>;

/**
 * The entry fields a key source reads.
 * @experimental
 */
export type WagKeyEntry = Pick<
  WagEntryOptions,
  'issuer' | 'jwks' | 'jwksUri' | 'discovery' | 'allowLoopback' | 'algorithms'
>;

/**
 * The network pieces and clock a key source uses; replaced in tests only.
 * @experimental
 */
export interface WagKeySourceDeps extends WagFetchDeps {
  /** The current time in milliseconds. */
  now?: () => number;
}

interface LoadedKeySet {
  jwks: JSONWebKeySet;
  loadedAt: number;
  byAlgorithm: Map<string, JWTVerifyGetKey>;
}

interface LoadedMetadata {
  jwksUri: string;
  loadedAt: number;
}

/**
 * The keys of one WAG entry only; an unknown key refetches at most once per 30 s, and an expired set is never used.
 * @experimental
 */
export class WagKeySource {
  private keySet?: LoadedKeySet;
  private metadata?: LoadedMetadata;
  private pendingKeySet?: Promise<LoadedKeySet>;
  private pendingMetadata?: Promise<LoadedMetadata>;
  private lastFetchAt = Number.NEGATIVE_INFINITY;
  private readonly algorithms: readonly string[];
  private readonly scope: WagFetchScope;
  private readonly now: () => number;

  constructor(
    private readonly entry: WagKeyEntry,
    context: WagEntryContext = {},
    private readonly deps: WagKeySourceDeps = {},
  ) {
    this.algorithms = entry.algorithms ?? WAG_DEFAULT_ALGORITHMS;
    this.scope = { ...context, allowLoopback: entry.allowLoopback };
    this.now = deps.now ?? Date.now;
    if (entry.jwks) {
      this.keySet = { jwks: entry.jwks, loadedAt: Number.POSITIVE_INFINITY, byAlgorithm: new Map() };
    }
  }

  /** The algorithms a grant's `alg` may name for this entry: the entry's, and those its keys carry. */
  get keyAlgorithms(): readonly string[] {
    const carried = (this.keySet?.jwks.keys ?? []).map((key) => key.alg).filter((alg) => alg !== undefined);
    return [...new Set([...this.algorithms, ...carried])].filter((alg) =>
      (WAG_SIGNING_ALGORITHMS as readonly string[]).includes(alg),
    );
  }

  /** A `jwtVerify` key function that answers with this entry's keys only; header key locations are never read. */
  readonly getKey = async (header: CompactJWSHeaderParameters, token: FlattenedJWSInput): Promise<VerifyKey> => {
    const algorithm = header.alg;
    if (typeof algorithm !== 'string' || !(WAG_SIGNING_ALGORITHMS as readonly string[]).includes(algorithm)) {
      throw new WagError('alg_not_allowed');
    }
    const keySet = await this.currentKeySet();
    try {
      return await this.select(keySet, header, token);
    } catch (error) {
      if (!this.mayRefetchFor(error)) throw error;
      const refreshed = await this.loadKeySet();
      return this.select(refreshed, header, token);
    }
  };

  private async select(
    keySet: LoadedKeySet,
    header: CompactJWSHeaderParameters,
    token: FlattenedJWSInput,
  ): Promise<VerifyKey> {
    const algorithm = header.alg;
    let localSet = keySet.byAlgorithm.get(algorithm);
    if (!localSet) {
      const usable = keySet.jwks.keys.filter((key) => this.isUsableWith(key, algorithm));
      if (usable.length === 0) throw new WagError('alg_not_allowed');
      const jose = await loadJose();
      localSet = jose.createLocalJWKSet({ keys: usable });
      keySet.byAlgorithm.set(algorithm, localSet);
    }
    return localSet(header, token);
  }

  /** A key that carries `alg` is used only with it; a key without `alg` with the entry's algorithms. */
  private isUsableWith(key: JWK, algorithm: string): boolean {
    if (key.alg !== undefined) return key.alg === algorithm;
    return this.algorithms.includes(algorithm);
  }

  private mayRefetchFor(error: unknown): boolean {
    if (this.entry.jwks) return false;
    const code = (error as { code?: unknown }).code;
    const isUnknownKey =
      code === 'ERR_JWKS_NO_MATCHING_KEY' || (error instanceof WagError && error.reason === 'alg_not_allowed');
    return isUnknownKey && this.now() - this.lastFetchAt >= WAG_UNKNOWN_KID_COOLDOWN_MS;
  }

  private async currentKeySet(): Promise<LoadedKeySet> {
    const { keySet } = this;
    if (keySet && this.now() - keySet.loadedAt < WAG_KEY_SET_MAX_AGE_MS) return keySet;
    if (this.pendingKeySet) return this.pendingKeySet;
    // Here the last fetch failed or the set expired; a failed fetch is retried at most once per cooldown.
    if (this.now() - this.lastFetchAt < WAG_UNKNOWN_KID_COOLDOWN_MS) throw new WagError('key_fetch_failed');
    return this.loadKeySet();
  }

  private loadKeySet(): Promise<LoadedKeySet> {
    this.pendingKeySet ??= this.fetchKeySet().finally(() => {
      this.pendingKeySet = undefined;
    });
    return this.pendingKeySet;
  }

  private async fetchKeySet(): Promise<LoadedKeySet> {
    this.lastFetchAt = this.now();
    try {
      const jwksUri = this.entry.jwksUri ?? (await this.currentMetadata()).jwksUri;
      const jwks = await fetchWagKeySet(jwksUri, this.scope, this.deps);
      this.keySet = { jwks, loadedAt: this.now(), byAlgorithm: new Map() };
      return this.keySet;
    } catch (error) {
      if (error instanceof WagError) throw error;
      throw new WagError('key_fetch_failed', { cause: error });
    }
  }

  private async currentMetadata(): Promise<LoadedMetadata> {
    const { metadata } = this;
    if (metadata && this.now() - metadata.loadedAt < WAG_METADATA_MAX_AGE_MS) return metadata;
    this.pendingMetadata ??= this.fetchMetadata().finally(() => {
      this.pendingMetadata = undefined;
    });
    return this.pendingMetadata;
  }

  private async fetchMetadata(): Promise<LoadedMetadata> {
    this.metadata = undefined;
    const jwksUri = await discoverWagJwksUri(this.entry.issuer, this.scope, this.deps);
    this.metadata = { jwksUri, loadedAt: this.now() };
    return this.metadata;
  }
}
