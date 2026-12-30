/**
 * @jest-environment jsdom
 */
/**
 * `html` / `trustedHtml` — the explicit trusted-markup API for UI templates (#601).
 */
import { createTemplateHelpers, html, isTrustedHtml, trustedHtml, type TrustedHtml } from '../index';

const PAYLOAD = '<img src=x onerror="window.__trusted_html_xss=1">';

function parse(markup: TrustedHtml | string): Document {
  return new DOMParser().parseFromString(`<body>${String(markup)}</body>`, 'text/html');
}

function injectedElements(doc: Document): Element[] {
  return Array.from(doc.querySelectorAll('img, svg, iframe, script, [onerror], [onload]'));
}

describe('html tagged template', () => {
  it('keeps the literal markup and escapes an interpolated string', () => {
    const doc = parse(html`<b id="name">${PAYLOAD}</b>`);

    expect(doc.querySelector('b#name')?.textContent).toBe(PAYLOAD);
    expect(injectedElements(doc)).toEqual([]);
  });

  it('escapes quotes so a value cannot leave a quoted attribute', () => {
    const doc = parse(html`<a id="link" title="${'" onmouseover="alert(1)'}">x</a>`);
    const link = doc.querySelector('a#link');

    expect(link?.getAttribute('title')).toBe('" onmouseover="alert(1)');
    expect(link?.hasAttribute('onmouseover')).toBe(false);
  });

  it('passes a nested html value through without escaping it again', () => {
    const inner = html`<i>${'a & b'}</i>`;
    const outer = html`<p>${inner}</p>`;

    expect(String(outer)).toBe('<p><i>a &amp; b</i></p>');
  });

  it('passes a trustedHtml value through as markup', () => {
    expect(String(html`<div>${trustedHtml('<hr>')}</div>`)).toBe('<div><hr></div>');
  });

  it('joins arrays without separators, escaping each plain item', () => {
    const items = ['<one>', 'two'];
    // prettier-ignore
    const markup = html`<ul>${items.map((item) => html`<li>${item}</li>`)}${['<raw>']}</ul>`;

    expect(String(markup)).toBe('<ul><li>&lt;one&gt;</li><li>two</li>&lt;raw&gt;</ul>');
  });

  it('renders null, undefined and false as nothing and other values as escaped text', () => {
    expect(String(html`[${null}${undefined}${false}${0}${true}${42}]`)).toBe('[0true42]');
  });

  it('keeps the escape sequences of the literal parts', () => {
    // prettier-ignore
    const markup = html`<pre>a\nb</pre>`;

    expect(String(markup)).toBe('<pre>a\nb</pre>');
  });
});

describe('trustedHtml / isTrustedHtml', () => {
  it('wraps markup and returns it from toString and template literals', () => {
    const value = trustedHtml('<em>hi</em>');

    expect(isTrustedHtml(value)).toBe(true);
    expect(String(value)).toBe('<em>hi</em>');
    expect(`${value}`).toBe('<em>hi</em>');
  });

  it('is frozen', () => {
    expect(Object.isFrozen(trustedHtml('<b></b>'))).toBe(true);
  });

  it.each([
    ['a plain string', '<b>x</b>'],
    ['null', null],
    ['a number', 1],
    ['an object with string keys that look like a brand', { html: '<b>x</b>', __trustedHtml: true }],
    ['a JSON round-trip of a trusted value', JSON.parse(JSON.stringify(trustedHtml('<b>x</b>')))],
  ])('does not treat %s as trusted', (_label, value) => {
    expect(isTrustedHtml(value)).toBe(false);
  });

  it('recognises a value branded by another copy of the module', () => {
    const foreign = { [Symbol.for('@frontmcp/uipack/trusted-html')]: '<b>x</b>', toString: () => '<b>x</b>' };

    expect(isTrustedHtml(foreign)).toBe(true);
  });
});

describe('a value that fills a URL attribute', () => {
  const link = 'https://example.com/?a=1&b=2';

  it.each([
    ['an https link', html`<a href="${link}">x</a>`, '<a href="https://example.com/?a=1&amp;b=2">x</a>'],
    ['a phone link', html`<a href="${'tel:+4712345678'}">x</a>`, '<a href="tel:+4712345678">x</a>'],
    ['an image', html`<img src="${'data:image/png;base64,aa'}" />`, '<img src="data:image/png;base64,aa" />'],
    ['a relative link', html`<a href="${'docs'}/${'a b'}">x</a>`, '<a href="docs/a b">x</a>'],
    ['a trusted value', html`<a href="${trustedHtml('javascript:go()')}">x</a>`, '<a href="javascript:go()">x</a>'],
    ['text of the page', html`<p>${'javascript:go()'}</p>`, '<p>javascript:go()</p>'],
    ['another attribute', html`<p title="${'javascript:go()'}">x</p>`, '<p title="javascript:go()">x</p>'],
  ])('keeps %s', (_label, markup, expected) => {
    expect(String(markup)).toBe(expected);
  });

  it.each([
    ['quoted', html`<a href="${'javascript:go()'}">x</a>`, '<a href="#">x</a>'],
    ['unquoted', html`<a class="b" href=${'javascript:go()'}>x</a>`, '<a class="b" href=#>x</a>'],
    ['in two parts', html`<form action="${'java'}${'script:go()'}">x</form>`, '<form action="#">x</form>'],
  ])('writes # for a javascript: URL, %s', (_label, markup, expected) => {
    expect(String(markup)).toBe(expected);
  });
});

describe('template helpers', () => {
  it('expose html and trustedHtml that work when destructured', () => {
    const { html: tag, trustedHtml: trust } = createTemplateHelpers();

    expect(isTrustedHtml(tag`<b>${'<i>'}</b>`)).toBe(true);
    expect(String(tag`<b>${'<i>'}</b>`)).toBe('<b>&lt;i&gt;</b>');
    expect(String(trust('<i>ok</i>'))).toBe('<i>ok</i>');
  });
});
