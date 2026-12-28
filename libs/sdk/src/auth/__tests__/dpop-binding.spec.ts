import type { ServerRequest } from '../../common';
import { dpopRequestUrl } from '../dpop-binding';

describe('dpopRequestUrl', () => {
  const requestFor = (target: string) =>
    ({ url: target, protocol: 'https', headers: { host: 'desk.example.com' } }) as unknown as ServerRequest;

  it.each([
    ['/mcp', 'https://desk.example.com/mcp'],
    ['/mcp?page=2', 'https://desk.example.com/mcp?page=2'],
    ['//', 'https://desk.example.com//'],
    ['//mcp', 'https://desk.example.com//mcp'],
    ['//other.example.com/mcp', 'https://desk.example.com//other.example.com/mcp'],
    ['https://desk.example.com/mcp', 'https://desk.example.com/mcp'],
  ])('names the host of the request and the target %s as sent', (target, address) => {
    expect(dpopRequestUrl(requestFor(target))).toBe(address);
  });
});
