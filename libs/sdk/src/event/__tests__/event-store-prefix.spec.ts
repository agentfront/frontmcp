/** Under which prefix each endpoint of a server keeps its events in the server's one `events.store`. */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { createTestFetchServer, createTestJwtIssuer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, event, type FrontMcpConfigInput } from '../../common';
import { createEventSubscriptionStore } from '../subscription/event-subscription-store.factory';

jest.mock('../subscription/event-subscription-store.factory', () => {
  const actual = jest.requireActual('../subscription/event-subscription-store.factory');
  return { ...actual, createEventSubscriptionStore: jest.fn(actual.createEventSubscriptionStore) };
});

jest.setTimeout(30_000);

const report = event({ name: 'report.ready', payloadSchema: { text: z.string() } });

@App({ id: 'desk', name: 'Desk', events: [report] })
class DeskApp {}

@App({ id: 'partners', name: 'Partners', events: [report] })
class PartnersApp {}

@App({ id: 'partners', name: 'Partners', events: [report], standalone: true })
class StandaloneApp {}

/** The prefixes a server's endpoints open their stores with, in order. */
async function prefixesOf(config: Partial<FrontMcpConfigInput>): Promise<Array<string | undefined>> {
  const issuer = await createTestJwtIssuer();
  jest.mocked(createEventSubscriptionStore).mockClear();
  const { instance } = await createTestFetchServer({
    info: { name: 'reports', version: '1.0.0' },
    auth: {
      mode: 'transparent',
      provider: issuer.issuer,
      providerConfig: { jwks: issuer.jwks },
      requireAudience: false,
    },
    future: { eventKeysByApp: true },
    ...config,
  } as FrontMcpConfigInput);
  await instance.shutdown();
  return jest
    .mocked(createEventSubscriptionStore)
    .mock.calls.map(([options]) => options?.keyPrefix)
    .sort();
}

const APP_PART = /app:[0-9a-f]{16}:$/;

it('is the prefix of the server for the endpoint of its apps, configured or by its name', async () => {
  expect(await prefixesOf({ apps: [DeskApp] })).toEqual([expect.stringMatching(/^mcp:events:[0-9a-f]{16}:$/)]);
  expect(await prefixesOf({ apps: [DeskApp], events: { store: { keyPrefix: 'reports:' } } })).toEqual(['reports:']);
});

it('is that of the server for each app with an endpoint of its own without the option', async () => {
  const split = await prefixesOf({ apps: [DeskApp, PartnersApp], splitByApp: true, future: {} } as never);

  expect(split[0]).toMatch(/^mcp:events:[0-9a-f]{16}:$/);
  expect(split).toEqual([split[0], split[0]]);
});

it.each([
  ['by its name', undefined, /^mcp:events:[0-9a-f]{16}:/],
  ['configured', { store: { keyPrefix: 'reports:' } }, /^reports:/],
])(
  'is one of its own below the prefix of the server (%s) for an app with an endpoint, under the option',
  async (_label, events, server) => {
    const split = await prefixesOf({ apps: [DeskApp, PartnersApp], splitByApp: true, events } as never);
    const beside = await prefixesOf({ apps: [DeskApp, StandaloneApp], events });

    expect(split).toEqual([expect.stringMatching(APP_PART), expect.stringMatching(APP_PART)]);
    expect(split[0]).not.toBe(split[1]);
    expect(split.every((prefix) => server.test(prefix ?? ''))).toBe(true);
    expect(beside[1]).toMatch(APP_PART);
    expect(beside[1]?.replace(APP_PART, '')).toBe(beside[0]);
    expect(split).toContain(beside[1]);
  },
);
