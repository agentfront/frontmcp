/** Copies the pieces of a body into one buffer. `limit` only caps how it grows: the caller refuses a longer body. */
export class ReceivedBytes {
  private buffer = new Uint8Array(0);
  private length = 0;

  constructor(private readonly limit = Infinity) {}

  add(piece: Uint8Array): void {
    const needed = this.length + piece.byteLength;
    if (needed > this.buffer.byteLength) {
      const doubled = Math.min(this.buffer.byteLength * 2, this.limit);
      const grown = new Uint8Array(Math.max(needed, doubled));
      grown.set(this.buffer);
      this.buffer = grown;
    }
    this.buffer.set(piece, this.length);
    this.length = needed;
  }

  /** The bytes added since the last call, in a buffer of exactly their size. */
  take(): Uint8Array<ArrayBuffer> {
    const bytes = this.length === this.buffer.byteLength ? this.buffer : this.buffer.slice(0, this.length);
    this.buffer = new Uint8Array(0);
    this.length = 0;
    return bytes;
  }
}
