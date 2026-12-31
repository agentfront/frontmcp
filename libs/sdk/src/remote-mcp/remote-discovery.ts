/**
 * What the token sources that present a grant for somebody read before they send one: the remote's protected resource
 * metadata (RFC 9728) and an authorization server's metadata (RFC 8414), each used only when it names what it was
 * fetched for.
 */
import { RemoteAuthError } from '../errors/remote.errors';
import { firstJson, isSameUrl, wellKnownUrls } from './remote-oauth';

/**
 * The first resource metadata found; its `resource` must be the identifier its URL was built from (RFC 9728).
 * @throws RemoteAuthError when the remote publishes none, or it names another resource
 */
export async function findResourceMetadata(
  appId: string,
  remote: URL,
  endsAt: number,
): Promise<{ resourceMetadata: Record<string, unknown>; resource: string }> {
  const metadataUrls = wellKnownUrls(remote, 'oauth-protected-resource');
  for (const [index, metadataUrl] of metadataUrls.entries()) {
    const resourceMetadata = await firstJson([metadataUrl], undefined, endsAt);
    if (!resourceMetadata) continue;
    const identifier = index === metadataUrls.length - 1 ? remote.origin : remote.href;
    const resource = resourceMetadata['resource'];
    if (typeof resource !== 'string' || !isSameUrl(resource, identifier)) {
      throw new RemoteAuthError(
        appId,
        `the protected resource metadata at ${metadataUrl.href} names no resource that is ${identifier}, so no grant is sent`,
      );
    }
    return { resourceMetadata, resource };
  }
  throw new RemoteAuthError(appId, 'the remote publishes no protected resource metadata, so no grant is sent');
}

/** The metadata of an authorization server or OpenID provider whose `issuer` is exactly `issuer`; undefined without one. */
export function findIssuerMetadata(issuer: string, endsAt: number): Promise<Record<string, unknown> | undefined> {
  const issuerUrl = new URL(issuer);
  return firstJson(
    [
      ...wellKnownUrls(issuerUrl, 'oauth-authorization-server'),
      ...wellKnownUrls(issuerUrl, 'openid-configuration'),
      new URL(`${issuerUrl.href.replace(/\/$/, '')}/.well-known/openid-configuration`),
    ],
    (metadata) => metadata['issuer'] === issuer,
    endsAt,
  );
}
