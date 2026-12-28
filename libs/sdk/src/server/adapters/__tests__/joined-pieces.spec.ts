import { PassThrough, Readable } from 'node:stream';
import { gunzipSync, gzipSync } from 'node:zlib';

import { joinSmallPieces } from '../node-http/joined-pieces';

/** The pieces a listener of `stream` gets once small ones are joined. */
function piecesOf(stream: Readable): Promise<Buffer[]> {
  joinSmallPieces(stream);
  return new Promise((resolve, reject) => {
    const pieces: Buffer[] = [];
    stream.on('data', (piece: Buffer) => pieces.push(piece));
    stream.on('end', () => resolve(pieces));
    stream.on('error', reject);
  });
}

describe('joinSmallPieces', () => {
  it('hands on a body that comes in several pieces', async () => {
    const pieces = await piecesOf(Readable.from([Buffer.from('{"a"'), Buffer.from(':'), Buffer.from('1}')]));

    expect(Buffer.concat(pieces).toString()).toBe('{"a":1}');
  });

  it('keeps the order of small and large pieces', async () => {
    const large = Buffer.alloc(10_000, 'b');
    const pieces = await piecesOf(Readable.from([Buffer.from('a'), large, Buffer.from('c')]));

    expect(pieces.map((piece) => piece.length)).toEqual([1 + large.length, 1]);
    expect(Buffer.concat(pieces).toString()).toBe(`a${large.toString()}c`);
  });

  it('ends an empty body without a piece', async () => {
    expect(await piecesOf(Readable.from([]))).toEqual([]);
  });

  it('hands the pieces on to a stream it is piped into', async () => {
    const body = gzipSync('compressed');
    const source = Readable.from([body.subarray(0, 5), body.subarray(5)]);
    joinSmallPieces(source);

    const [piped] = (await source.pipe(new PassThrough()).toArray()) as Buffer[];

    expect(gunzipSync(piped).toString()).toBe('compressed');
  });

  it('passes an error on', async () => {
    const failing = new Readable({ read: () => failing.destroy(new Error('cut off')) });

    await expect(piecesOf(failing)).rejects.toThrow('cut off');
  });
});
