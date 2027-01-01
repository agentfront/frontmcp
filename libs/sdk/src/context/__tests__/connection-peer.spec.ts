import { peerAddressOf } from '../connection-peer';

describe('peerAddressOf', () => {
  it('is the address the connection had when it was first asked for', () => {
    const socket: { remoteAddress?: string } = { remoteAddress: '198.51.100.9' };
    expect(peerAddressOf({ socket })).toBe('198.51.100.9');
    socket.remoteAddress = undefined;
    expect(peerAddressOf({ socket })).toBe('198.51.100.9');
  });

  it('is asked for again while the connection gives none', () => {
    const socket: { remoteAddress?: string } = {};
    expect(peerAddressOf({ socket })).toBeUndefined();
    socket.remoteAddress = '198.51.100.9';
    expect(peerAddressOf({ socket })).toBe('198.51.100.9');
  });

  it('is undefined for a request without a socket', () => {
    expect(peerAddressOf(undefined)).toBeUndefined();
    expect(peerAddressOf({})).toBeUndefined();
  });
});
