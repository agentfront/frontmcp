import { FrontMcpLogger } from '../../../common/interfaces/logger.interface';
import { redactingLogger, redactJwtShapedText, redactLogValue } from '../wag-log-redaction';

const JWS = 'eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJhZ2VudCJ9.c2lnbmF0dXJl';
const JWE = 'eyJhbGciOiJSU0EtT0FFUCJ9.a2V5.aXY.Y2lwaGVy.dGFn';

describe('redactJwtShapedText', () => {
  it('replaces a JWS and a JWE anywhere in a text', () => {
    expect(redactJwtShapedText(`assertion=${JWS}&x=${JWE} done`)).toBe('assertion=[REDACTED]&x=[REDACTED] done');
  });

  it('replaces a JWT that ends the text, and keeps separators at either end', () => {
    expect(redactJwtShapedText(JWS)).toBe('[REDACTED]');
    expect(redactJwtShapedText(` ${JWS}`)).toBe(' [REDACTED]');
    expect(redactJwtShapedText(`${JWS} `)).toBe('[REDACTED] ');
    expect(redactJwtShapedText('')).toBe('');
  });

  it('keeps text without a JWT-shaped run', () => {
    expect(redactJwtShapedText('eyJ only, a.b.c and https://wip.example.com')).toBe(
      'eyJ only, a.b.c and https://wip.example.com',
    );
  });

  it('reads a long text in one pass', () => {
    const text = `${'a.'.repeat(200_000)}!`;
    const started = Date.now();
    expect(redactJwtShapedText(text)).toBe(text);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('redactLogValue', () => {
  it('replaces credential fields and JWT-shaped strings in nested values', () => {
    expect(redactLogValue({ assertion: 'x', body: { access_token: 'y', note: `bearer ${JWS}` }, list: [JWS] })).toEqual(
      {
        assertion: '[REDACTED]',
        body: { access_token: '[REDACTED]', note: 'bearer [REDACTED]' },
        list: ['[REDACTED]'],
      },
    );
  });
});

describe('redactingLogger', () => {
  it('redacts every argument before the logger writes it', () => {
    const written: unknown[][] = [];
    const capture = (...args: unknown[]) => written.push(args);
    const inner = {
      child: () => inner,
      verbose: capture,
      debug: capture,
      info: capture,
      warn: capture,
      error: capture,
    } as unknown as FrontMcpLogger;

    const logger = redactingLogger(inner);
    logger.warn(`token ${JWS}`, { assertion: JWS });
    logger.child('wag').error(new Error(`failed for ${JWS}`));

    expect(written).toEqual([['token [REDACTED]', { assertion: '[REDACTED]' }], ['failed for [REDACTED]']]);
  });
});
