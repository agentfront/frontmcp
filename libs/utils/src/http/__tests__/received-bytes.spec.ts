import { ReceivedBytes } from '../received-bytes';

describe('ReceivedBytes', () => {
  it('gives the pieces back as one body', () => {
    const received = new ReceivedBytes(8);
    for (const piece of [[1], [2, 3], [], [4, 5, 6]]) received.add(Uint8Array.from(piece));

    expect(received.take()).toEqual(Uint8Array.of(1, 2, 3, 4, 5, 6));
  });

  it('starts anew after the bytes were taken', () => {
    const received = new ReceivedBytes();
    received.add(Uint8Array.of(1, 2));
    const first = received.take();
    received.add(Uint8Array.of(3));

    expect(first).toEqual(Uint8Array.of(1, 2));
    expect(received.take()).toEqual(Uint8Array.of(3));
    expect(received.take()).toHaveLength(0);
  });

  it('takes a body that ends at the limit', () => {
    const received = new ReceivedBytes(5);
    for (const value of [1, 2, 3, 4, 5]) received.add(Uint8Array.of(value));

    expect(received.take()).toEqual(Uint8Array.of(1, 2, 3, 4, 5));
  });
});
