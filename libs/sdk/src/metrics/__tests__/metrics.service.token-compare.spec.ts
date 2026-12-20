/** `/metrics` token auth compares the presented token in constant time, over digests of equal length. */
import * as utils from '@frontmcp/utils';

import { MetricsService } from '../metrics.service';

jest.mock('@frontmcp/utils', () => {
  const actual = jest.requireActual('@frontmcp/utils');
  return { ...actual, timingSafeEqual: jest.fn(actual.timingSafeEqual) };
});

const timingSafeEqual = utils.timingSafeEqual as jest.MockedFunction<typeof utils.timingSafeEqual>;

describe('MetricsService.authorize token compare', () => {
  const service = new MetricsService({ enabled: true, auth: { token: 'metrics-reader-token' } });

  beforeEach(() => {
    timingSafeEqual.mockClear();
  });

  it.each([
    ['the right token', 'Bearer metrics-reader-token', 200],
    ['a wrong token of the same length', 'Bearer metrics-reader-tokem', 403],
    ['a prefix of the token', 'Bearer metrics', 403],
    ['a longer token', 'Bearer metrics-reader-token-and-more', 403],
  ])('compares %s in constant time', (_label, header, status) => {
    expect(service.authorize(header)).toBe(status);
    expect(timingSafeEqual).toHaveBeenCalledTimes(1);
    const [presented, expected] = timingSafeEqual.mock.calls[0];
    expect(presented.length).toBe(expected.length);
  });
});
