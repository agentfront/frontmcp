import type { EventEmitter } from 'node:events';

import { ReceivedBytes } from '@frontmcp/utils';

const JOINED_BYTES = 4096;

/** Lets `stream` hand on its small pieces joined, for a body parser that keeps every piece until the body ends. */
export function joinSmallPieces(stream: EventEmitter): void {
  const emit = stream.emit.bind(stream);
  const joined = new ReceivedBytes(JOINED_BYTES);
  let length = 0;
  const handOnJoined = () => {
    if (length === 0) return;
    length = 0;
    emit('data', Buffer.from(joined.take().buffer));
  };
  stream.emit = (event: string | symbol, ...values: unknown[]) => {
    const [piece] = values;
    if (event === 'data' && Buffer.isBuffer(piece) && (length > 0 || piece.length < JOINED_BYTES)) {
      joined.add(piece);
      length += piece.length;
      if (length >= JOINED_BYTES) handOnJoined();
      return true;
    }
    if (event === 'data' || event === 'end') handOnJoined();
    return emit(event, ...values);
  };
}
