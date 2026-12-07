import type { LandingPageOptions } from '../common/types/options/http';
import { normalizeEntryPrefix } from '../common/utils/path.utils';
import { mcpEndpointPath } from '../mcp-registry/mcp-registry.utils';

interface LandingPageScope {
  readonly entryPath: string;
  readonly routeBase: string;
  readonly metadata: { http?: { landingPage?: boolean | LandingPageOptions } };
}

interface LandingPageRequestLike {
  method: string;
  path: string;
  accept: string | null | undefined;
}

/** The media types an `Accept` header accepts, leaving out the ones it gives `q=0`. */
function acceptedMediaTypes(accept: string): string[] {
  return accept.split(',').flatMap((entry) => {
    const [mediaType, ...parameters] = entry.split(';').map((part) => part.trim().toLowerCase());
    const refused = parameters.some((parameter) => /^q=0(\.0{0,3})?$/.test(parameter.replace(/\s+/g, '')));
    return refused ? [] : [mediaType];
  });
}

/** The landing page's options: on unless `http.landingPage` is false (on by default since 2.0). */
export function landingPageOptionsOf(scope: LandingPageScope): LandingPageOptions | undefined {
  const landingPage = scope.metadata.http?.landingPage ?? true;
  if (landingPage === false) return undefined;
  return landingPage === true ? {} : landingPage;
}

/** Whether a request is a browser opening the MCP URL: a `GET` on the MCP path for HTML, not for an event stream. */
export function isLandingPageRequest(scope: LandingPageScope, request: LandingPageRequestLike): boolean {
  if (!landingPageOptionsOf(scope) || request.method.toUpperCase() !== 'GET' || !request.accept) return false;
  if (normalizeEntryPrefix(request.path) !== mcpEndpointPath(scope)) return false;
  const mediaTypes = acceptedMediaTypes(request.accept);
  return mediaTypes.includes('text/html') && !mediaTypes.includes('text/event-stream');
}
