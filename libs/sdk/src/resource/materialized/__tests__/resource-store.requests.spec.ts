import { describeResourceStoreRequests } from './resource-store.requests.suite';

jest.mock('@frontmcp/utils', () => {
  const actual = jest.requireActual<typeof import('@frontmcp/utils')>('@frontmcp/utils');
  return { ...actual, createStorage: jest.fn(actual.createStorage) };
});

describeResourceStoreRequests('Node');
