export const CURSOR_SEPARATOR = '.';
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

/** The id of a process in its cursors. The caller draws the UUID: a Worker draws none while its modules load. */
export function bootIdOf(uuid: string): string {
  return uuid.replace(/-/g, '');
}

/** The cursor of a position in a buffer: `<bootId>.<sequence>`. */
export function bufferCursorOf(bootId: string, sequence: number): string {
  return `${bootId}${CURSOR_SEPARATOR}${sequence}`;
}

/** How long a cursor of a buffer gets: every later poll or stream has to be able to name it. */
export const LONGEST_BUFFER_CURSOR_LENGTH = bufferCursorOf(bootIdOf(NIL_UUID), Number.MAX_SAFE_INTEGER).length;
