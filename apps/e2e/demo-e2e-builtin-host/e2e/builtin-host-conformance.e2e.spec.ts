// The built-in host as future.builtInHost runs it, from the built @frontmcp/sdk, passes every host conformance case.
import { hostKit } from '@frontmcp/sdk';
import { describeHostConformance } from '@frontmcp/testing';

beforeAll(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterAll(() => jest.restoreAllMocks());

describeHostConformance('the built-in host', { host: (options) => hostKit().createBuiltInHost(options) });
