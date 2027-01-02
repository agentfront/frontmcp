/** The dashboard page's Content-Security-Policy names the hosts of the `cdn` option, and the page's own scripts. */
import { createHash } from 'node:crypto';

import { dashboardPluginOptionsSchema, type DashboardPluginOptionsInput } from '../dashboard.types';
import { generateDashboardHtml } from '../html/html.generator';
import { dashboardPageCsp } from '../html/page-csp';

function policyOf(cdn: DashboardPluginOptionsInput['cdn']): Record<string, string[]> {
  const csp = dashboardPageCsp(dashboardPluginOptionsSchema.parse({ cdn }).cdn, PAGE);
  return Object.fromEntries(
    csp.split('; ').map((directive) => {
      const [name, ...sources] = directive.split(' ');
      return [name, sources];
    }),
  );
}

const copies = {
  react: '/assets/react.js',
  reactDom: '/assets/react-dom.js',
  reactDomClient: '/assets/react-dom-client.js',
  reactJsxRuntime: '/assets/jsx-runtime.js',
  xyflow: '/assets/xyflow.js',
  dagre: '/assets/dagre.js',
  xyflowCss: '/assets/xyflow.css',
};

const unique = (source: string, at: number, all: string[]) => all.indexOf(source) === at;

const SCRIPTS = ['{ "imports": {} }', "\n  import 'react';\n  const café = '<div>';\n"];
const PAGE = `<script type="importmap">${SCRIPTS[0]}</script>\n<p>text</p><script type="module">${SCRIPTS[1]}</script>`;
const digestOf = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
const DIGESTS = SCRIPTS.map(digestOf);

/** Values that would end a script, or open a comment in it, if they were written as they are. */
const HARD_PATH = '/o\'ps"<!--<script></script>\r\n-->\u2028';
const HARD_COPY = 'https://copies.example.com/re\'act<x>"<!--</script>.js';

describe('dashboardPageCsp', () => {
  it('names each inline script of the page by the digest of its text', () => {
    expect(policyOf({})['script-src'].slice(0, 2)).toEqual(DIGESTS);
  });

  it.each<[string, DashboardPluginOptionsInput]>([
    ['its path', { basePath: HARD_PATH }],
    ['a library', { cdn: { react: HARD_COPY } }],
    ['its path and a UI of your own', { basePath: HARD_PATH, cdn: { entrypoint: HARD_COPY } }],
  ])('names the three scripts a browser reads, whatever %s holds', (_title, input) => {
    const options = dashboardPluginOptionsSchema.parse(input);
    const page = generateDashboardHtml(options);
    const scripts = page
      .split(/<script[^>]*>/)
      .slice(1)
      .map((rest) => rest.slice(0, rest.indexOf('</script>')));

    expect(page.match(/<\/?script\b/gi)).toEqual(Array(3).fill(['<script', '</script']).flat());
    expect(scripts.join()).not.toMatch(/<!--|\r/);
    expect(dashboardPageCsp(options.cdn, page)).toContain(` script-src ${scripts.map(digestOf).join(' ')} https://`);
  });

  it('takes the modules of a library from the origins it lists too, without a UI of your own', () => {
    const policy = policyOf({ ...copies, origins: ['https://modules.example.com'] });

    expect(policy['script-src']).toEqual([...DIGESTS, "'self'", 'https://modules.example.com']);
    expect(policy['connect-src']).toEqual(["'self'"]);
  });

  it('allows the default libraries from esm.sh, and data from the server of the page only', () => {
    expect(policyOf({})).toEqual({
      'default-src': ["'none'"],
      'script-src': [...DIGESTS, 'https://esm.sh'],
      'style-src': ["'unsafe-inline'", 'https://esm.sh'],
      'connect-src': ["'self'"],
      'img-src': ["'self'", 'data:'],
      'font-src': ["'self'", 'data:'],
      'base-uri': ["'none'"],
      'form-action': ["'self'"],
    });
  });

  it('names this server for copies it hosts itself', () => {
    const policy = policyOf(copies);
    expect(policy['script-src']).toEqual([...DIGESTS, "'self'"]);
    expect(policy['style-src']).toEqual(["'unsafe-inline'", "'self'"]);
  });

  it.each([
    ['https://cdn.example.com:8443/react.js?v=1;x', 'https://cdn.example.com:8443'],
    ['https://user:word@cdn.example.com/react.js', 'https://cdn.example.com'],
    ['http://localhost:3000/react.js', 'http://localhost:3000'],
    ['http://127.0.0.1:3000/react.js', 'http://127.0.0.1:3000'],
    ['https://[2001:db8::1]/react.js', 'https://[2001:db8::1]'],
    ['./assets/react.js', "'self'"],
  ])('names the origin of %s', (react, source) => {
    expect(policyOf({ ...copies, react })['script-src']).toEqual([...DIGESTS, source, "'self'"].filter(unique));
  });

  it.each([
    'https://cdn.example.com;x/react.js',
    'https://*.example.com/react.js',
    '//cdn.example.com/react.js',
    'http://cdn.example.com/react.js',
    'data:text/javascript,export default 1',
    'cdn.example.com/react.js',
    'http://[',
  ])('takes no URL without an origin it can name: %s', (react) => {
    expect(() => policyOf({ ...copies, react })).toThrow('has to be an https: URL');
    expect(() => policyOf({ ...copies, origins: [react] })).toThrow('has to be an https: URL');
  });

  it('lets a UI of your own load data from its host and from the origins it lists', () => {
    const entrypoint = 'https://ui.example.com/dashboard.js';
    const policy = policyOf({ ...copies, entrypoint, origins: ['https://api.example.com'] });
    const own = ['https://ui.example.com', 'https://api.example.com'];

    expect(policy['script-src']).toEqual([...DIGESTS, "'self'", ...own]);
    expect(policy['connect-src']).toEqual(["'self'", ...own]);
    expect(policy['img-src']).toEqual(["'self'", 'data:', ...own]);
  });
});
