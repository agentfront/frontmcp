/** What a stored record of a sign-in carries beside the record: the `info.name` of the server that wrote it. */
export interface RecordServer {
  server?: string;
}

/** `record` as `serverName` stores it; without a name it is stored as it is. */
export function namedRecord<T extends object>(record: T, serverName: string | undefined): T & RecordServer {
  return serverName === undefined ? record : { ...record, server: serverName };
}

/**
 * The record `stored` holds, or null when it is not one of `serverName`: names are compared exactly. A record without
 * a name counts as the server's own with `unnamed: 'accepted'`. Without `serverName` every record does.
 */
export function ownRecord<T extends object>(
  stored: T & RecordServer,
  serverName: string | undefined,
  unnamed: 'accepted' | 'refused',
): T | null {
  const { server, ...record } = stored;
  const isOwn = serverName === undefined || (server === undefined ? unnamed === 'accepted' : server === serverName);
  return isOwn ? (record as T) : null;
}
