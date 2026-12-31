export interface RedirectCandidate {
  status: number;
  type?: string;
}

/**
 * Whether a `fetch` response made with `redirect: 'manual'` is a redirect. Browser runtimes return
 * an `opaqueredirect` response with status 0 and no readable `Location`, so status alone misses it.
 */
export function isRedirectResponse(response: RedirectCandidate): boolean {
  return response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400);
}

/** `fetch` that fails when the server answers with a redirect. Use it wherever a redirect must not be followed. */
export async function fetchWithoutRedirect(
  url: string | URL,
  init: RequestInit,
  send: typeof fetch = fetch,
): Promise<Response> {
  const response = await send(url, { ...init, redirect: 'manual' });
  if (!isRedirectResponse(response)) return response;
  await response.body?.cancel().catch(() => undefined);
  throw new Error(`the server answered with a redirect (HTTP ${response.status}), which is not followed`);
}
