/**
 * The SDK's rewritten patterns give the same results as the patterns they replaced, and stay
 * linear on input from a request or a download that made those take quadratic time.
 */

import { looksLikeEsmSource } from '../esm-loader/esm-module-loader';
import { dashedWordsOf } from '../scope/flows/request-log.redaction';
import { decodeHeaderValue, encodeHeaderValue } from '../transport/mcp-20260728/header-codec';

/** A 32-bit xorshift generator: integer-only, so every bit of its state stays exact. */
function xorshift32(seed: number): () => number {
  let state = seed | 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
}

/** Deterministic strings over `alphabet`, so a failure names a reproducible input. Every token appears. */
function samples(alphabet: string[], count = 4000, maxLength = 12): string[] {
  const next = xorshift32(0x3c6ef3);
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    let text = '';
    for (let j = next() % (maxLength + 1); j > 0; j--) text += alphabet[next() % alphabet.length];
    out.push(text);
  }
  const missing = alphabet.filter((token) => !out.some((text) => text.includes(token)));
  if (missing.length > 0) throw new Error(`the samples leave out ${JSON.stringify(missing)}`);
  return out;
}

/** Milliseconds `run` takes. */
function timed(run: () => unknown): number {
  const started = performance.now();
  run();
  return performance.now() - started;
}

const LONG = 100_000;

describe('looksLikeEsmSource', () => {
  const previous = /^\s*(export\s|import\s)/m;

  it('recognizes the same sources as before', () => {
    const sources = [
      'export default 1',
      '  import x from "y"',
      '\n\nexport {}',
      'module.exports = 1',
      'exports.x = 1',
      'x\n \texport const a = 1',
    ];
    for (const source of [...sources, ...samples(['export', 'import', ' ', '\t', '\n', '\r', '\u2028', 'x'])]) {
      expect([source, looksLikeEsmSource(source)]).toEqual([source, previous.test(source)]);
    }
  });

  it('takes linear time on many empty lines', () => {
    const source = `${'\n'.repeat(LONG)}x`;
    expect(timed(() => looksLikeEsmSource(source))).toBeLessThan(50);
  });
});

describe('dashedWordsOf', () => {
  const previous = (name: string) =>
    name
      .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
      .replace(/[_\s]+/g, '-')
      .toLowerCase();

  it('splits names into the same words as before', () => {
    const names = ['apiKey', 'api_key', 'API Key', 'APIKey', 'XMLHttpRequest', 'MCPSessionId', 'ABCdEFg', 'aBCd', 'AB'];
    for (const name of [...names, ...samples(['A', 'B', 'a', 'b', '1', '_', ' '])]) {
      expect([name, dashedWordsOf(name)]).toEqual([name, previous(name)]);
    }
  });

  it('takes linear time on a long run of capitals', () => {
    const name = 'A'.repeat(LONG);
    expect(timed(() => dashedWordsOf(name))).toBeLessThan(50);
  });
});

describe('decodeHeaderValue', () => {
  it('decodes padded and unpadded Base64 as before', () => {
    for (const value of ['héllo', 'a', 'ab', 'abc', '名前']) {
      const encoded = encodeHeaderValue(value);
      expect(decodeHeaderValue(encoded)).toBe(value);
      expect(decodeHeaderValue(encoded.replace(/=+\?=$/, '?='))).toBe(value);
    }
    expect(decodeHeaderValue('=?base64?not base64?=')).toBeUndefined();
  });

  it('takes linear time on a long run of `=` that fails at the end', () => {
    const value = `=?base64?${'='.repeat(LONG)}x?=`;
    expect(timed(() => decodeHeaderValue(value))).toBeLessThan(50);
  });
});
