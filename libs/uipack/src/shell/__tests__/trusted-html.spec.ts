/**
 * @jest-environment jsdom
 */
/**
 * `html` / `trustedHtml` — the explicit trusted-markup API for UI templates (#601).
 */
import { createTemplateHelpers, html, isTrustedHtml, trustedHtml, type TrustedHtml } from '../index';
import { isScriptUrl } from '../sanitize-html';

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
  // Prettier would rewrite the markup of an `html` template
  const asWritten = html;

  it.each([
    ['an https link', html`<a href="${link}">x</a>`, '<a href="https://example.com/?a=1&amp;b=2">x</a>'],
    ['a phone link', html`<a href="${'tel:+4712345678'}">x</a>`, '<a href="tel:+4712345678">x</a>'],
    ['an image', html`<img src="${'data:image/png;base64,aa'}" />`, '<img src="data:image/png;base64,aa" />'],
    ['a relative link', html`<a href="${'docs'}/${'a b'}">x</a>`, '<a href="docs/a b">x</a>'],
    ['a trusted value', html`<a href="${trustedHtml('javascript:go()')}">x</a>`, '<a href="javascript:go()">x</a>'],
    ['text of the page', html`<p>${'javascript:go()'}</p>`, '<p>javascript:go()</p>'],
    [
      'a value the template begins',
      asWritten`<a href="/docs/${'a b'}\t${'c'}#top">x</a>`,
      '<a href="/docs/a b\tc#top">x</a>',
    ],
    ['code of the template', asWritten`<a href="javascript:go(${1})">x</a>`, '<a href="javascript:go(1)">x</a>'],
    [
      'a search',
      asWritten`<a href="/find?q='${'javascript:go()'}'">x</a>`,
      `<a href="/find?q='javascript:go()'">x</a>`,
    ],
    ['text after a link', asWritten`<a href="/a">x</a> ${'javascript:go()'}`, '<a href="/a">x</a> javascript:go()'],
    [
      'another attribute after a link',
      asWritten`<a href="${'/a'}" title="${'javascript:go()'}">x</a>`,
      '<a href="/a" title="javascript:go()">x</a>',
    ],
    ['another attribute', html`<p title="${'javascript:go()'}">x</p>`, '<p title="javascript:go()">x</p>'],
    ['text that reads like a link', asWritten`<p>href="${'javascript:go()'}"</p>`, '<p>href="javascript:go()"</p>'],
    [
      'an attribute whose text reads like a link',
      asWritten`<a title='href="${'javascript:go()'}"'>x</a>`,
      `<a title='href="javascript:go()"'>x</a>`,
    ],
    [
      'code of a template in a list',
      asWritten`<p>${[asWritten`<a href="javascript:go()">x</a>`, 'y']}</p>`,
      '<p><a href="javascript:go()">x</a>y</p>',
    ],
    ['a tag named like a property', asWritten`<constructor>${'x'}</constructor>`, '<constructor>x</constructor>'],
  ])('keeps %s', (_label, markup, expected) => {
    expect(String(markup)).toBe(expected);
  });

  it.each([
    ['quoted', html`<a href="${'javascript:go()'}">x</a>`, '<a href="#">x</a>'],
    ['unquoted', html`<a class="b" href=${'javascript:go()'}>x</a>`, '<a class="b" href=#>x</a>'],
    ['in two parts', html`<form action="${'java'}${'script:go()'}">x</form>`, '<form action="#">x</form>'],
    ['with a tab between its parts', asWritten`<a href="${'java'}\t${'script:go()'}">x</a>`, '<a href="#">x</a>'],
    [
      'with a line break between its parts',
      asWritten`<a href="${'java'}\r\n${'script:go()'}">x</a>`,
      '<a href="#">x</a>',
    ],
    [
      'with a tab entity between its parts',
      asWritten`<a href="${'java'}&Tab;${'script:go()'}">x</a>`,
      '<a href="#">x</a>',
    ],
    ['with an entity in two parts', asWritten`<a href="${'java'}&${'#9;script:go()'}">x</a>`, '<a href="#">x</a>'],
    ['after a control character', asWritten`<a href=" ${'\u0001java'}${'script:go()'}">x</a>`, '<a href="#">x</a>'],
    ['that the template begins', asWritten`<a href="java${'script:go()'}">x</a>`, '<a href="#">x</a>'],
    ['that the template begins, unquoted', asWritten`<a href=java${'script:go()'}>x</a>`, '<a href=#>x</a>'],
    [
      'that the template begins with an entity',
      asWritten`<a href="&#106;ava${'script:go()'}">x</a>`,
      '<a href="#">x</a>',
    ],
    [
      'after an empty trusted value',
      asWritten`<a href="${trustedHtml('')}${'javascript:go()'}">x</a>`,
      '<a href="#">x</a>',
    ],
    ['in single quotes', asWritten`<a href='${'java'}\n${'script:go("a")'}'>x</a>`, "<a href='#'>x</a>"],
    [
      'in the second link',
      asWritten`<a href="${'/a'}">x</a><a href="${'java'}\t${'script:go()'}">y</a>`,
      '<a href="/a">x</a><a href="#">y</a>',
    ],
    ['that nothing closes', asWritten`<a href="${'java'}\t${'script:go()'}`, '<a href="#'],
    [
      'after an attribute whose text reads like a link',
      asWritten`<a title='href="${'details'}' href="${'javascript:go()'}">x</a>`,
      `<a title='href="details' href="#">x</a>`,
    ],
    ['after a quote in the text', asWritten`<p>a="b <a href="${'javascript:go()'}">x</a>`, '<p>a="b <a href="#">x</a>'],
    [
      'after a quote in a comment',
      asWritten`<!-- <a b="${'c'} --><a href="${'javascript:go()'}">x</a>`,
      '<!-- <a b="c --><a href="#">x</a>',
    ],
    [
      'after a quote in a script',
      asWritten`<script>a<b="</script><a href="${'javascript:go()'}">x</a>`,
      '<script>a<b="</script><a href="#">x</a>',
    ],
    ['in a tag whose name is a value', asWritten`<${'a'} href="${'javascript:go()'}">x`, '<a href="#">x'],
    [
      'in the attributes of a tag that another template writes',
      asWritten`<a ${asWritten`title="a<b" href="${'javascript:go()'}"`}>x</a>`,
      '<a title="a<b" href="#">x</a>',
    ],
    [
      'after text whose end tag is written in parts',
      asWritten`<textarea>a="</${'textarea'}><a href="${'javascript:go()'}">x</a>`,
      '<textarea>a="</textarea><a href="#">x</a>',
    ],
    [
      'after text in a tag that closes itself',
      asWritten`<textarea/><a title="</textarea><a href="${'javascript:go()'}">x</a>`,
      '<textarea/><a title="</textarea><a href="#">x</a>',
    ],
    [
      'after text within the HTML of a drawing',
      asWritten`<svg><foreignObject><textarea><a title="</textarea><a href="${'javascript:go()'}">x</a></svg>`,
      '<svg><foreignObject><textarea><a title="</textarea><a href="#">x</a></svg>',
    ],
    [
      'after a section of a drawing',
      asWritten`<svg><![CDATA[<a b="]]><a href="${'javascript:go()'}">x</a></svg>`,
      '<svg><![CDATA[<a b="]]><a href="#">x</a></svg>',
    ],
    [
      'after the same element in a page and in a drawing',
      asWritten`<textarea><a title="</textarea><svg><textarea><p><a href="${'javascript:go()'}">x</a>`,
      '<textarea><a title="</textarea><svg><textarea><p><a href="#">x</a>',
    ],
    [
      'after a script that writes another',
      asWritten`<script><!--<script></script><a title="--></script><a href="${'javascript:go()'}">x</a>`,
      '<script><!--<script></script><a title="--></script><a href="#">x</a>',
    ],
    [
      'after a comment with an unusual end',
      asWritten`<!--!><a title="--><a href="${'javascript:go()'}">x</a>`,
      '<!--!><a title="--><a href="#">x</a>',
    ],
    ['in a template of its own', asWritten`<a href="${asWritten`${'javascript:go()'}`}">x</a>`, '<a href="#">x</a>'],
    [
      'in parts that are templates of their own',
      asWritten`<a href="${[asWritten`${'java'}`, asWritten`${'script:go()'}`]}">x</a>`,
      '<a href="#">x</a>',
    ],
    [
      'in a tag that begins once another value is gone',
      asWritten`${'href=javascript:go()'}<a title="<svg ${'href=javascript:go()'}><img alt="x">`,
      'href=# title="<svg href=#><img alt="x">',
    ],
    ['in an attribute that is a value', asWritten`<a ${'href=javascript:go()'}>x</a>`, '<a href=#>x</a>'],
  ])('writes # for a javascript: URL, %s', (_label, markup, expected) => {
    expect(String(markup)).toBe(expected);
  });

  it('reads the parts of a template as a parser does, in any order', () => {
    const parts =
      `<a |<a href="|<a href='|<a href=| href="| href='| href=|"|'| title="| title='|>| |/|=|<|</a>|</|text |it's |` +
      `<svg/>|<foreignObject>|<textarea>|<textarea/>|</textarea>|<math>|<![CDATA[|]]>|<table>|<iframe>|` +
      `<!--|-->|<!-->|<!doctype html>|<script>|</script>|<style>|</style>|<title>|</title>|<svg>|</svg>|/>|\t|<b|?`;
    const literals = parts.split('|');
    const values = [
      'javascript:go()',
      'java',
      'script:go()',
      '\tjavascript:go()',
      'href=javascript:go()',
      '',
      'textarea',
    ];
    let state = 7;
    const next = (count: number) => (state = (state * 48_271) % 2_147_483_647) % count;
    const written: string[] = [];
    let links = 0;

    for (let round = 0; round < 4_000; round++) {
      const strings = Array.from({ length: 2 + next(3) }, () =>
        Array.from({ length: next(5) }, () => literals[next(literals.length)]).join(''),
      );
      const filled = strings.slice(1).map(() => values[next(values.length)]);
      const markup = String(html(Object.assign(strings, { raw: strings }), ...filled));
      for (const link of Array.from(parse(markup).querySelectorAll('[href]'))) {
        links++;
        if (isScriptUrl(link.getAttribute('href') ?? '')) written.push(JSON.stringify({ strings, filled }));
      }
    }

    expect(links).toBeGreaterThan(200);
    expect(written).toEqual([]);
  }, 60_000);

  /** Quadratic work takes 256 times as long for 16 times the length. A slow or busy machine stays far below 80. */
  function expectLinear(timeOf: (count: number) => number, count: number) {
    const least = (length: number) => Math.min(...Array.from({ length: 4 }, () => timeOf(length)));

    expect(least(count) / Math.max(least(count / 16), 1)).toBeLessThan(80);
  }

  it.each(['<a', '<a ', '<a/b=', '<a href=', '<a b="', '<a b=\'" ', ' href =', 'title="<" ', '<!-- <a b="'])(
    'reads a long run of %s in linear time',
    (part) => {
      const timeOf = (count: number) => {
        const markup = trustedHtml(part.repeat(count));
        const start = performance.now();
        html`${markup}${'x'}`;
        return performance.now() - start;
      };

      expectLinear(timeOf, 200_000);
    },
    120_000,
  );

  it('reads a value of many parts in linear time', () => {
    const timeOf = (count: number) => {
      const strings = ['<a href="', ...Array.from({ length: count }, () => ' '.repeat(50)), '">x</a>'];
      const values = Array.from({ length: count + 1 }, () => 'java\t');
      const start = performance.now();
      html(Object.assign(strings, { raw: strings }), ...values);
      return performance.now() - start;
    };

    expectLinear(timeOf, 20_000);
  }, 120_000);
});

describe('template helpers', () => {
  it('expose html and trustedHtml that work when destructured', () => {
    const { html: tag, trustedHtml: trust } = createTemplateHelpers();

    expect(isTrustedHtml(tag`<b>${'<i>'}</b>`)).toBe(true);
    expect(String(tag`<b>${'<i>'}</b>`)).toBe('<b>&lt;i&gt;</b>');
    expect(String(trust('<i>ok</i>'))).toBe('<i>ok</i>');
  });
});
