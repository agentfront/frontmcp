import { withoutCheckedStores, withoutStores, withStoresOf } from '../front-mcp-stores';

const stores = {
  redis: { url: 'redis://cache:6379' },
  pubsub: { host: 'pubsub' },
  sqlite: { path: '/data/sessions.sqlite' },
  jobs: { enabled: true, store: { redis: { url: 'redis://jobs:6379' } } },
  idempotency: { ttl: 60, store: { type: 'cloudflare-d1' } },
  events: { enabled: true, store: { sqlite: { path: '/data/events.sqlite' } } },
  tasks: { enabled: true, redis: { url: 'redis://tasks:6379' }, sqlite: { path: '/data/tasks.sqlite' } },
  transport: {
    protocol: 'legacy',
    persistence: { redis: { url: 'redis://sessions:6379' } },
    eventStore: { enabled: true, provider: 'redis', redis: { url: 'redis://events:6379' } },
  },
  elicitation: { enabled: true, redis: { url: 'redis://elicitation:6379' } },
  throttle: { enabled: true, storage: { type: 'memory' } },
  auth: {
    mode: 'local',
    tokenStorage: { redis: { host: 'tokens' } },
    secureStore: { sqlite: { path: '/data/secrets.sqlite' } },
  },
};

describe('the store settings of a server config', () => {
  it('are left out, but for those a build checks, and every other setting is kept', () => {
    const { idempotency, events } = stores;
    expect(withoutStores({ info: { name: 'stores' }, ...stores })).toEqual({
      info: { name: 'stores' },
      jobs: { enabled: true, store: undefined },
      idempotency,
      events,
      tasks: { enabled: true, redis: undefined, sqlite: undefined },
      transport: { protocol: 'legacy', persistence: undefined, eventStore: undefined },
      elicitation: { enabled: true, redis: undefined },
      throttle: { enabled: true, storage: undefined },
      auth: { mode: 'local', tokenStorage: undefined, secureStore: undefined },
    });
  });

  it.each([
    ['cloudflare-d1', { type: 'cloudflare-d1' }],
    ['redis', undefined],
    ['sqlite', undefined],
  ])('keep a jobs.store of type %s for the check only when it needs no connection', (type, kept) => {
    const config = { redis: stores.redis, jobs: { enabled: true, store: { type } } };

    expect(withoutStores(config)).toEqual({ jobs: { enabled: true, store: kept } });
  });

  it('that a build checks are left out of the checked config', () => {
    const { jobs, idempotency, events, tasks } = stores;
    expect(withoutCheckedStores({ jobs, idempotency, events, tasks })).toEqual({
      jobs: { enabled: true, store: undefined },
      idempotency: { ttl: 60, store: undefined },
      events: { enabled: true, store: undefined },
      tasks,
    });
  });

  it('leave a setting that is not an object as given, for the schema to refuse', () => {
    const jobs = Object.assign([], { enabled: true, store: false });

    expect(withoutStores({ jobs, tasks: 'all' })).toEqual({ jobs, tasks: 'all' });
  });

  it('are put back as the source gives them', () => {
    expect(withStoresOf(withoutStores(stores), stores)).toEqual(stores);
  });

  it('are put back only where the config has the setting they belong to, and only those the source has', () => {
    const restored = withStoresOf({ info: { name: 'stores' }, tasks: { enabled: true } }, stores);

    expect(restored).toEqual({
      info: { name: 'stores' },
      redis: stores.redis,
      pubsub: stores.pubsub,
      sqlite: stores.sqlite,
      tasks: { enabled: true, redis: stores.tasks.redis, sqlite: stores.tasks.sqlite },
    });
    expect(withStoresOf({ jobs: { enabled: true } }, { jobs: { enabled: true } })).toEqual({ jobs: { enabled: true } });
  });
});
