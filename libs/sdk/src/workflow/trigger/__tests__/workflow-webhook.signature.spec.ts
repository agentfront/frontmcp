import {
  checkWorkflowWebhookSignature,
  signWorkflowWebhook,
  WORKFLOW_WEBHOOK_TOLERANCE_SECONDS,
  WorkflowWebhookReplayGuard,
} from '../workflow-webhook.signature';

const SECRET = 'test-webhook-secret-0123456789abcdef';
const NOW = 1_700_000_000;
const encoder = new TextEncoder();

function signed(body: string, options: { secret?: string; timestamp?: number } = {}) {
  const timestamp = String(options.timestamp ?? NOW);
  const bytes = encoder.encode(body);
  return {
    headers: {
      'x-frontmcp-timestamp': timestamp,
      'x-frontmcp-signature': signWorkflowWebhook(options.secret ?? SECRET, timestamp, bytes),
    },
    body: bytes,
  };
}

describe('signWorkflowWebhook', () => {
  it('is v1= and the hex HMAC-SHA256 of "<timestamp>.<body>"', () => {
    // openssl: printf '1700000000.{"ref":"main"}' | openssl dgst -sha256 -hmac test-webhook-secret-0123456789abcdef
    expect(signWorkflowWebhook(SECRET, '1700000000', encoder.encode('{"ref":"main"}'))).toBe(
      'v1=820bfffa0c920faf3cad16779c308076f847b30c404ecdd92255dd6b44f132d0',
    );
  });
});

describe('checkWorkflowWebhookSignature', () => {
  it('answers what identifies a signed request, the same however its hex is written, and as often as it is asked', () => {
    const request = signed('{}', { timestamp: NOW + 5 });
    const hex = request.headers['x-frontmcp-signature'].slice(3);
    const upperCase = { ...request.headers, 'x-frontmcp-signature': `v1=${hex.toUpperCase()}` };

    expect(checkWorkflowWebhookSignature(request, SECRET, NOW)).toEqual({ signature: hex, timestamp: NOW + 5 });
    expect(checkWorkflowWebhookSignature({ ...request, headers: upperCase }, SECRET, NOW)).toEqual({
      signature: hex,
      timestamp: NOW + 5,
    });
  });

  it('takes an array header', () => {
    const request = signed('{}');
    const headers = { ...request.headers, 'x-frontmcp-timestamp': [request.headers['x-frontmcp-timestamp']] };

    expect(checkWorkflowWebhookSignature({ ...request, headers }, SECRET, NOW)).toMatchObject({ timestamp: NOW });
  });

  it('refuses a request without either header as unsigned', () => {
    const { headers, body } = signed('{}');

    const signatureOnly = { 'x-frontmcp-signature': headers['x-frontmcp-signature'] };
    const timestampOnly = { 'x-frontmcp-timestamp': headers['x-frontmcp-timestamp'] };

    expect(checkWorkflowWebhookSignature({ headers: {}, body }, SECRET, NOW)).toBe('unsigned');
    expect(checkWorkflowWebhookSignature({ headers: signatureOnly, body }, SECRET, NOW)).toBe('unsigned');
    expect(checkWorkflowWebhookSignature({ headers: timestampOnly, body }, SECRET, NOW)).toBe('unsigned');
  });

  it.each([
    ['a signature without its version', (hex: string) => ({ 'x-frontmcp-signature': hex.slice(3) })],
    ['a signature of another version', (hex: string) => ({ 'x-frontmcp-signature': `v2=${hex.slice(3)}` })],
    ['a short signature', (hex: string) => ({ 'x-frontmcp-signature': hex.slice(0, -2) })],
    ['a timestamp that is not a number', () => ({ 'x-frontmcp-timestamp': 'soon' })],
    ['a timestamp in milliseconds past 12 digits', () => ({ 'x-frontmcp-timestamp': '1700000000000' })],
  ])('refuses %s as malformed', (_label, override) => {
    const request = signed('{}');
    const headers = { ...request.headers, ...override(request.headers['x-frontmcp-signature']) };

    expect(checkWorkflowWebhookSignature({ ...request, headers }, SECRET, NOW)).toBe('malformed');
  });

  it('refuses a timestamp outside the tolerance, either way, as expired', () => {
    const late = signed('{}', { timestamp: NOW - WORKFLOW_WEBHOOK_TOLERANCE_SECONDS - 1 });
    const early = signed('{}', { timestamp: NOW + WORKFLOW_WEBHOOK_TOLERANCE_SECONDS + 1 });
    const edge = signed('{}', { timestamp: NOW - WORKFLOW_WEBHOOK_TOLERANCE_SECONDS });

    expect(checkWorkflowWebhookSignature(late, SECRET, NOW)).toBe('expired');
    expect(checkWorkflowWebhookSignature(early, SECRET, NOW)).toBe('expired');
    expect(checkWorkflowWebhookSignature(edge, SECRET, NOW)).toMatchObject({
      timestamp: NOW - WORKFLOW_WEBHOOK_TOLERANCE_SECONDS,
    });
  });

  it('refuses another secret, a changed body and a changed timestamp as a bad signature', () => {
    const request = signed('{"ref":"main"}');
    const otherBody = { ...request, body: encoder.encode('{"ref":"prod"}') };
    const otherTime = { ...request, headers: { ...request.headers, 'x-frontmcp-timestamp': String(NOW + 1) } };

    expect(checkWorkflowWebhookSignature(signed('{}', { secret: `${SECRET}-other` }), SECRET, NOW)).toBe(
      'bad signature',
    );
    expect(checkWorkflowWebhookSignature(otherBody, SECRET, NOW)).toBe('bad signature');
    expect(checkWorkflowWebhookSignature(otherTime, SECRET, NOW)).toBe('bad signature');
  });
});

describe('WorkflowWebhookReplayGuard', () => {
  it('forgets a signature once its timestamp leaves the tolerance', () => {
    const guard = new WorkflowWebhookReplayGuard();

    expect(guard.claim('a', NOW, NOW)).toBeUndefined();
    expect(guard.claim('a', NOW, NOW + WORKFLOW_WEBHOOK_TOLERANCE_SECONDS)).toBe('replayed');
    expect(guard.claim('a', NOW, NOW + WORKFLOW_WEBHOOK_TOLERANCE_SECONDS + 1)).toBeUndefined();
  });

  it('remembers at most 10000 signatures, refusing new ones rather than forgetting one before it expires', () => {
    const guard = new WorkflowWebhookReplayGuard();
    for (let index = 0; index < 10_000; index++) guard.claim(`signature-${index}`, NOW, NOW);

    expect(guard.claim('signature-10000', NOW, NOW)).toBe('too many');
    expect(guard.claim('signature-0', NOW, NOW)).toBe('replayed');
    expect(guard.claim('signature-10000', NOW, NOW + WORKFLOW_WEBHOOK_TOLERANCE_SECONDS + 1)).toBeUndefined();
  });
});
