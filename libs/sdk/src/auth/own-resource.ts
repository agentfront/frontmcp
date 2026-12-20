/** The path of a resource URI without a trailing slash, the part that tells the apps of one server apart. */
function resourcePathOf(uri: string): string | undefined {
  if (!URL.canParse(uri)) return undefined;
  const path = new URL(uri).pathname.replace(/\/+$/, '');
  return path === '' ? '/' : path;
}

/** Whether a resource recorded on a grant is this app's own: the same path, whichever host the request came on. */
export function isOwnResource(recorded: string | undefined, own: string): boolean {
  return recorded === undefined || resourcePathOf(recorded) === resourcePathOf(own);
}
