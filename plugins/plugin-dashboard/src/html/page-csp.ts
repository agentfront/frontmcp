import { base64Encode, isLocalhost, sha256 } from '@frontmcp/utils';

import type { CdnConfig } from '../dashboard.types';

/** A host as the policy can name it: no wildcard, and nothing a policy reads as something else. */
const NAMED_HOST = /^(?:\[[\da-f:.]+\]|[\w.-]+)(?::\d+)?$/i;

/** A path of this server. `//` and `/\` begin a host instead. */
const OWN_PATH = /^(?:\/(?![/\\])|\.\.?\/)/;

/**
 * The origin a URL names in the policy; undefined when it names none: it is no `https:` URL (`http:` is taken for this
 * machine only), or its host is not that of one server.
 */
export function policyOriginOf(url: string): string | undefined {
  if (!URL.canParse(url)) return undefined;
  const { protocol, hostname, host, origin } = new URL(url);
  const isSafe = protocol === 'https:' || (protocol === 'http:' && isLocalhost(hostname));
  return isSafe && NAMED_HOST.test(host) ? origin : undefined;
}

/** What the policy calls the place a script or stylesheet is loaded from: its origin, or `'self'` for a path. */
export function policySourceOf(url: string): string | undefined {
  return OWN_PATH.test(url) ? "'self'" : policyOriginOf(url);
}

const sourcesOf = (...urls: (string | undefined)[]): string[] => [
  ...new Set(urls.flatMap((url) => (url === undefined ? [] : (policySourceOf(url) ?? [])))),
];

/** The digest of the text of each script written into `page`, which is how the policy names an inline script. */
const inlineScriptSourcesOf = (page: string): string[] =>
  Array.from(
    page.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g),
    ([, text]) => `'sha256-${base64Encode(sha256(text))}'`,
  );

/**
 * The Content-Security-Policy of the dashboard page: the scripts and the stylesheet come from the hosts `cdn` names, the
 * inline scripts are those of `page`, the HTML it is sent with, and the page calls its own server only. A UI of your own
 * (`cdn.entrypoint`) may also load data, styles, images and fonts from those hosts and from `cdn.origins`. There is no
 * nonce: a browser would pass it on to what a script imports, from any host.
 */
export function dashboardPageCsp(cdn: CdnConfig, page: string): string {
  const libraries = [cdn.react, cdn.reactDom, cdn.reactDomClient, cdn.reactJsxRuntime, cdn.xyflow, cdn.dagre];
  const scripts = sourcesOf(...libraries, cdn.entrypoint, ...cdn.origins);
  const ownUi = cdn.entrypoint === undefined ? [] : sourcesOf(cdn.entrypoint, ...cdn.origins);
  const directives: [string, string[]][] = [
    ['default-src', ["'none'"]],
    ['script-src', [...inlineScriptSourcesOf(page), ...scripts]],
    ['style-src', ["'unsafe-inline'", ...sourcesOf(cdn.xyflowCss), ...ownUi]],
    ['connect-src', ["'self'", ...ownUi]],
    ['img-src', ["'self'", 'data:', ...ownUi]],
    ['font-src', ["'self'", 'data:', ...ownUi]],
    ['base-uri', ["'none'"]],
    ['form-action', ["'self'"]],
  ];
  return directives.map(([name, sources]) => [name, ...new Set(sources)].join(' ')).join('; ');
}
