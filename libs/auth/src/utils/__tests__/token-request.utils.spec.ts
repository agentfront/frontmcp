import { SignJWT } from 'jose';

import {
  authorizationDetailsRefusal,
  namesResource,
  readBasicClientCredentials,
  readTokenRequestClient,
  requestedResources,
  resolveBasicClient,
} from '../token-request.utils';

const basic = (pair: string) => `Basic ${Buffer.from(pair).toString('base64')}`;
const formEncoded = (id: string, secret: string) => basic(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`);
const noClient = async () => false;

function assertionOf(sub: string | undefined): Promise<string> {
  const jwt = new SignJWT({}).setProtectedHeader({ alg: 'HS256' });
  if (sub !== undefined) jwt.setSubject(sub);
  return jwt.sign(new TextEncoder().encode('any-test-key-of-at-least-32-bytes!!'));
}

describe('readBasicClientCredentials', () => {
  it('finds nothing without a Basic header', () => {
    expect(readBasicClientCredentials(undefined)).toBeUndefined();
    expect(readBasicClientCredentials('Bearer abc')).toBeUndefined();
  });

  it('has one reading when form-decoding changes nothing', () => {
    expect(readBasicClientCredentials(basic('agent:value'))).toEqual({
      sent: { clientId: 'agent', clientSecret: 'value' },
    });
  });

  it('has the pair as sent and the form-decoded one when they differ', () => {
    expect(readBasicClientCredentials(formEncoded('agent one', 'a+b %/=&:c'))).toEqual({
      sent: { clientId: 'agent%20one', clientSecret: 'a%2Bb%20%25%2F%3D%26%3Ac' },
      decoded: { clientId: 'agent one', clientSecret: 'a+b %/=&:c' },
    });
    expect(readBasicClientCredentials(basic('agent+one:v'))).toMatchObject({ decoded: { clientId: 'agent one' } });
  });

  it.each(['agent:100%', 'agent:%zz', 'agent:%ff', 'agent%:value'])(
    'has only the pair as sent when a percent sequence is malformed: %s',
    (pair) => {
      expect(readBasicClientCredentials(basic(pair))).toEqual({ sent: expect.any(Object) });
    },
  );

  it('splits at the first colon, so a secret may hold others', () => {
    expect(readBasicClientCredentials(basic('agent:a:b'))).toMatchObject({ sent: { clientSecret: 'a:b' } });
  });

  it('reads UTF-8, and Latin-1 as btoa() encodes it', () => {
    const latin1 = `Basic ${btoa('agent:gr\u00fcn')}`;

    expect(readBasicClientCredentials(basic('agent:gr\u00fcn \u2713'))).toMatchObject({
      sent: { clientSecret: 'gr\u00fcn \u2713' },
    });
    expect(readBasicClientCredentials(latin1)).toMatchObject({ sent: { clientSecret: 'gr\u00fcn' } });
  });

  it.each([basic(':value'), basic('agent'), 'Basic'.concat(' ', '====')])('calls %s malformed', (header) => {
    expect(readBasicClientCredentials(header)).toBe('malformed');
  });
});

describe('resolveBasicClient', () => {
  const twoIds = { sent: { clientId: 'a+b', clientSecret: 's+t' }, decoded: { clientId: 'a b', clientSecret: 's t' } };

  it('gives both readings of the secret when both name one client', async () => {
    const pair = { sent: { clientId: 'a', clientSecret: 's%2B' }, decoded: { clientId: 'a', clientSecret: 's+' } };

    expect(await resolveBasicClient(pair, undefined, noClient)).toEqual({
      clientId: 'a',
      clientSecrets: ['s+', 's%2B'],
    });
  });

  it('takes the decoded id when a client has it, with the decoded secret alone', async () => {
    expect(await resolveBasicClient(twoIds, undefined, async (id) => id === 'a b')).toEqual({
      clientId: 'a b',
      clientSecrets: ['s t'],
    });
  });

  it('takes the id as sent when no client has the decoded one, with the secret as sent alone', async () => {
    expect(await resolveBasicClient(twoIds, undefined, noClient)).toEqual({ clientId: 'a+b', clientSecrets: ['s+t'] });
  });

  it('takes the reading the client_id of the request names', async () => {
    const everyClient = async () => true;

    expect(await resolveBasicClient(twoIds, 'a+b', everyClient)).toEqual({ clientId: 'a+b', clientSecrets: ['s+t'] });
    expect(await resolveBasicClient(twoIds, 'a b', noClient)).toEqual({ clientId: 'a b', clientSecrets: ['s t'] });
  });
});

describe('readTokenRequestClient', () => {
  const none = { client_id: undefined, client_secret: undefined, client_assertion: undefined };

  it('gives the client parameters of the body, without those that have no value', () => {
    expect(readTokenRequestClient({ client_id: 'agent', client_secret: '', grant_type: 'x' }, undefined)).toEqual({
      parameters: { ...none, client_id: 'agent', client_assertion_type: undefined },
    });
  });

  it('takes a client_id beside a Basic header in either reading', () => {
    const header = formEncoded('agent one', 'value');

    expect(readTokenRequestClient({ client_id: 'agent one' }, header)).toHaveProperty('basic');
    expect(readTokenRequestClient({ client_id: 'agent%20one' }, header)).toHaveProperty('basic');
    expect(readTokenRequestClient({}, header)).toHaveProperty('basic');
  });

  it('names the client of an assertion by its subject', async () => {
    const assertion = await assertionOf('agent');

    expect(readTokenRequestClient({ client_assertion: assertion }, undefined)).toMatchObject({
      parameters: { client_id: 'agent' },
    });
    expect(readTokenRequestClient({ client_assertion: assertion, client_id: 'agent' }, undefined)).toMatchObject({
      parameters: { client_id: 'agent' },
    });
  });

  it('leaves an assertion that is no JWT to its verification', () => {
    expect(readTokenRequestClient({ client_assertion: 'no-jwt', client_id: 'agent' }, undefined)).toMatchObject({
      parameters: { client_id: 'agent', client_assertion: 'no-jwt' },
    });
  });

  it.each<[string, Record<string, unknown>, string | undefined]>([
    ['a Basic header and a secret', { client_secret: 'value' }, basic('agent:value')],
    ['a Basic header and an assertion', { client_assertion: 'x' }, basic('agent:value')],
    ['a Basic header and an assertion type', { client_assertion_type: 'x' }, basic('agent:value')],
    ['a secret and an assertion', { client_secret: 'value', client_assertion: 'x' }, undefined],
  ])('refuses %s with invalid_request', (_label, body, header) => {
    expect(readTokenRequestClient(body, header)).toEqual({
      error: 'invalid_request',
      error_description: 'Use one client authentication method',
    });
  });

  it('refuses a client_id that is not the one of the Basic header or of the assertion', async () => {
    const other = { client_id: 'other' };

    expect(readTokenRequestClient(other, basic('agent:value'))).toMatchObject({ error: 'invalid_request' });
    expect(readTokenRequestClient({ client_id: ['agent'] }, basic('agent:value'))).toMatchObject({
      error: 'invalid_request',
    });
    for (const sub of ['agent', undefined]) {
      const body = { ...other, client_assertion: await assertionOf(sub) };
      expect(readTokenRequestClient(body, undefined)).toMatchObject({ error: 'invalid_client' });
    }
  });

  it('refuses a malformed Basic header with invalid_client', () => {
    expect(readTokenRequestClient({}, basic(':value'))).toMatchObject({ error: 'invalid_client' });
  });
});

describe('authorizationDetailsRefusal', () => {
  it.each([undefined, '', '[]', ' [ ] ', []])('accepts %j as none', (value) => {
    expect(authorizationDetailsRefusal(value)).toBeUndefined();
  });

  it.each(['[{"type":"payment"}]', '{}', 'null', '[', '"[]"', {}, [{ type: 'payment' }], ['[]', '[]'], 0, null])(
    'refuses %j',
    (value) => {
      expect(authorizationDetailsRefusal(value)).toMatchObject({ error: 'invalid_authorization_details' });
    },
  );
});

describe('the resource parameter', () => {
  const own = 'https://desk.example.com/mcp';
  const isSame = (provided: string, canonical: string) => provided === canonical;

  it('has no value, one or several', () => {
    expect([undefined, '', own, [own, own]].map(requestedResources)).toEqual([[], [], [own], [own, own]]);
  });

  it('names this server only as a URL of it without a fragment', () => {
    expect(namesResource(own, own, isSame)).toBe(true);
    for (const value of [`${own}#tools`, 'https://other.example.com/mcp', 'desk', '', 7, undefined]) {
      expect(namesResource(value, own, () => value === own || String(value).startsWith(own))).toBe(false);
    }
  });
});
