/**
 * @file version-resolver.ts
 * @description Resolves semver ranges to concrete versions using the npm registry API.
 */

import { readTextWithLimit, shownAddress, withShownAddresses } from '@frontmcp/utils';

import { EsmRegistryAuthError, EsmVersionResolutionError } from '../errors/esm.errors';
import { getRegistryUrl, resolveRegistryToken, type EsmRegistryAuth } from './esm-auth.types';
import { fetchPackage } from './package-address';
import { type ParsedPackageSpecifier } from './package-specifier';
import { isDistTag, isValidVersion, maxSatisfying } from './semver.utils';

/** The largest bundle, or description of a package's versions, that is read from a registry. */
export const MAX_PACKAGE_ANSWER_BYTES = 64 * 1024 * 1024;

/**
 * Result of a version resolution.
 */
export interface VersionResolutionResult {
  /** The concrete version that was resolved */
  resolvedVersion: string;
  /** All available versions from the registry */
  availableVersions: string[];
  /** When the resolved version was published (ISO string) */
  publishedAt?: string;
}

/**
 * Options for the version resolver.
 */
export interface VersionResolverOptions {
  /** Authentication for private registries */
  registryAuth?: EsmRegistryAuth;
  /** Request timeout in milliseconds (default: 15000) */
  timeout?: number;
}

/**
 * Resolves semver ranges to concrete versions by querying the npm registry API.
 */
export class VersionResolver {
  private readonly registryAuth?: EsmRegistryAuth;
  private readonly timeout: number;

  constructor(options?: VersionResolverOptions) {
    this.registryAuth = options?.registryAuth;
    this.timeout = options?.timeout ?? 15000;
  }

  /**
   * Resolve a package specifier's semver range to a concrete version.
   *
   * @param specifier - Parsed package specifier with range
   * @returns Resolution result with concrete version
   * @throws EsmRegistryAuthError when the registry refuses the credentials
   * @throws EsmVersionResolutionError when the package is not found or no version matches the range
   */
  async resolve(specifier: ParsedPackageSpecifier): Promise<VersionResolutionResult> {
    try {
      return await this.fetchAndResolve(specifier);
    } catch (error) {
      if (error instanceof EsmRegistryAuthError) throw error;
      throw new EsmVersionResolutionError(specifier.fullName, specifier.range, error as Error);
    }
  }

  private async fetchAndResolve(specifier: ParsedPackageSpecifier): Promise<VersionResolutionResult> {
    const registryUrl = getRegistryUrl(this.registryAuth);
    const packageUrl = `${registryUrl}/${encodePackageName(specifier.fullName)}`;

    const headers: Record<string, string> = {
      Accept: 'application/json',
    };

    const token = resolveRegistryToken(this.registryAuth);
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    let response: Response;
    let data: NpmRegistryResponse | undefined;
    try {
      response = await fetchPackage(packageUrl, {
        headers,
        signal: controller.signal,
      });
      data = response.ok
        ? (JSON.parse(await readTextWithLimit(response, MAX_PACKAGE_ANSWER_BYTES)) as NpmRegistryResponse)
        : undefined;
    } catch (error) {
      if ((error as Error).name === 'AbortError') {
        throw new Error(`Timeout resolving version for "${specifier.fullName}" after ${this.timeout}ms`, {
          cause: error,
        });
      }
      const { message } = error as Error;
      const reason = withShownAddresses(message);
      throw new Error(
        `Failed to fetch package info for "${specifier.fullName}": ${reason}`,
        reason === message ? { cause: error } : undefined,
      );
    } finally {
      clearTimeout(timeoutId);
      controller.abort();
    }

    if (response.status === 401 || response.status === 403) {
      throw new EsmRegistryAuthError(registryUrl, `Registry returned ${response.status} for "${specifier.fullName}"`);
    }

    if (response.status === 404) {
      throw new Error(`Package "${specifier.fullName}" not found in registry at ${shownAddress(registryUrl)}`);
    }

    if (!data) {
      throw new Error(`Registry returned ${response.status} for "${specifier.fullName}": ${response.statusText}`);
    }

    return this.resolveFromRegistryData(specifier, data);
  }

  /**
   * Resolve version from already-fetched registry data.
   */
  private resolveFromRegistryData(
    specifier: ParsedPackageSpecifier,
    data: NpmRegistryResponse,
  ): VersionResolutionResult {
    const versions = Object.keys(data.versions ?? {});
    if (versions.length === 0) {
      throw new Error(`No versions found for "${specifier.fullName}"`);
    }

    // Handle 'latest' tag by checking dist-tags
    if (specifier.range === 'latest') {
      const latestVersion = data['dist-tags']?.['latest'];
      if (latestVersion && isValidVersion(latestVersion)) {
        return {
          resolvedVersion: latestVersion,
          availableVersions: versions,
          publishedAt: data.time?.[latestVersion],
        };
      }
    }

    // Handle other dist-tags (e.g., 'next', 'beta'); a version or a range is never read as a tag name
    if (isDistTag(specifier.range) && data['dist-tags']?.[specifier.range]) {
      const tagVersion = data['dist-tags'][specifier.range];
      if (isValidVersion(tagVersion)) {
        return {
          resolvedVersion: tagVersion,
          availableVersions: versions,
          publishedAt: data.time?.[tagVersion],
        };
      }
    }

    if (specifier.range !== 'latest' && isDistTag(specifier.range)) {
      const tags = Object.keys(data['dist-tags'] ?? {}).join(', ') || 'none';
      throw new Error(`"${specifier.range}" is not a dist-tag of "${specifier.fullName}" (its dist-tags: ${tags})`);
    }

    // Semver range resolution
    const resolved = maxSatisfying(versions, specifier.range);
    if (!resolved) {
      throw new Error(
        `No version of "${specifier.fullName}" satisfies range "${specifier.range}". ` +
          `Available versions: ${versions.slice(-5).join(', ')}${versions.length > 5 ? '...' : ''}`,
      );
    }

    return {
      resolvedVersion: resolved,
      availableVersions: versions,
      publishedAt: data.time?.[resolved],
    };
  }
}

/**
 * Encode a scoped package name for use in registry URLs.
 * '@scope/name' -> '@scope%2fname'
 */
function encodePackageName(name: string): string {
  return name.replace(/\//g, '%2f');
}

/**
 * Minimal npm registry response shape (we only use what we need).
 */
interface NpmRegistryResponse {
  name: string;
  'dist-tags'?: Record<string, string>;
  versions?: Record<string, unknown>;
  time?: Record<string, string>;
}
