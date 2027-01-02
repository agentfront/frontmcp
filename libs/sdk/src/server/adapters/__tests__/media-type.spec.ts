// Content-Type parameters, read with quoted values kept whole, for the HTTP hosts and the SSE transport.
import type * as http from 'node:http';

import { charsetParameter, mediaTypeOf, mediaTypeParts, unreadCharsetOf } from '../media-type';
import { isUtf8Json } from '../utf8-json.body';

const requestWith = (contentType?: string) =>
  ({ headers: contentType === undefined ? {} : { 'content-type': contentType } }) as http.IncomingMessage;

describe('media-type', () => {
  it('splits only on the semicolons outside quoted values', () => {
    expect(mediaTypeParts('text/plain; profile="a; charset=legacy"; charset=x')).toEqual([
      'text/plain',
      'profile="a; charset=legacy"',
      'charset=x',
    ]);
    expect(mediaTypeParts('text/plain; profile="a\\"; b"; q=1')).toEqual(['text/plain', 'profile="a\\"; b"', 'q=1']);
  });

  it('reads the media type lower-cased, without its parameters', () => {
    expect(mediaTypeOf(' Application/JSON ; charset=utf-8')).toBe('application/json');
  });

  it.each([
    ['application/json', undefined],
    ['application/json; charset=UTF-8', 'utf-8'],
    ['application/json;charset="utf-8"', 'utf-8'],
    ['application/json; charset = latin1', 'latin1'],
    ['application/json; profile="a; charset=iso-8859-1"; charset=utf-8', 'utf-8'],
    ['application/json; profile="a; charset=iso-8859-1"', undefined],
    ['application/json; charset="utf\\-8"', 'utf-8'],
  ])('reads the charset of %s as %s', (header, charset) => {
    expect(charsetParameter(header)).toBe(charset);
  });

  it('stays linear on a long unterminated quoted value', () => {
    const header = `application/json; a="${'\\;'.repeat(200_000)}`;
    const started = performance.now();

    expect(charsetParameter(header)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('unreadCharsetOf', () => {
  it.each([
    ['application/json; charset=utf-16le', 'utf-16le'],
    ['APPLICATION/JSON; CHARSET="Latin1"', 'latin1'],
    ['application/x-www-form-urlencoded; charset=iso-8859-1', 'iso-8859-1'],
    ['application/json, text/plain; charset=utf-16', 'utf-16'],
    ['text/plain; profile="a, b", Application/JSON; charset=utf-16', 'utf-16'],
  ])('names the charset of %s', (header, charset) => {
    expect(unreadCharsetOf(header)).toBe(charset);
  });

  it.each([
    '',
    'application/json',
    'application/json; charset=UTF-8',
    'text/plain; charset=latin1',
    'text/plain; profile="application/json"; charset=iso-8859-1',
    'text/plain; profile="a, application/json"; charset=iso-8859-1',
    'application/json-seq; charset=iso-8859-1',
  ])('is undefined for %j', (header) => {
    expect(unreadCharsetOf(header)).toBeUndefined();
  });
});

describe('isUtf8Json', () => {
  it.each([
    'application/json',
    'application/json; charset=utf-8',
    'application/json; charset=UTF-8',
    'application/json;charset="utf-8"',
    'application/json; charset=utf-8; foo=bar',
    'APPLICATION/JSON',
    'application/json; profile="x; charset=latin1"',
  ])('accepts %s', (contentType) => {
    expect(isUtf8Json(requestWith(contentType))).toBe(true);
  });

  it.each([
    undefined,
    'text/plain',
    'application/jsonx',
    'application/json-seq',
    'application/json; charset=latin1',
    'application/json; charset="utf-16le"',
  ])('refuses %s', (contentType) => {
    expect(isUtf8Json(requestWith(contentType))).toBe(false);
  });
});
