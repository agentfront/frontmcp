/** The path of a resource URI without a trailing slash, the part that tells the apps of one server apart. */
function resourcePathOf(uri: string): string | undefined {
  if (!URL.canParse(uri)) return undefined;
  const pathname = new URL(uri).pathname;
  let end = pathname.length;
  while (end > 0 && pathname[end - 1] === '/') end -= 1;
  return end === 0 ? '/' : pathname.slice(0, end);
}

/** Whether a resource recorded on a grant is this app's own: the same path, whichever host the request came on. */
export function isOwnResource(recorded: string | undefined, own: string): boolean {
  return recorded === undefined || resourcePathOf(recorded) === resourcePathOf(own);
}
