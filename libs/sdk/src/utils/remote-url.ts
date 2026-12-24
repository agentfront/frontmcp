/** The URL of a remote as logs and errors name it: without its user name and password, its query and its fragment. */
export function remoteUrlForLog(url: string): string {
  const [address] = url.split(/[?#]/, 1);
  return address.replace(/^([\w+.-]+:\/\/)[^/]*@/, '$1');
}
