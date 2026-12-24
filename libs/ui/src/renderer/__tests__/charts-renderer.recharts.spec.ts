/**
 * The chart renderer with recharts loaded: what each kind of chart gives recharts to read a text's rows with. recharts
 * copies a row's own properties to the elements it draws, so a row it gets holds the text's row in one property.
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { chartsRenderer } from '../charts';

type Props = Record<string, unknown>;
type Read = (row: unknown) => unknown;

/** The props of every recharts component a chart rendered, by the component's name. */
let rendered: Array<{ component: string; props: Props }> = [];

jest.mock('../common/use-lazy-module', () => ({
  useLazyModule: () =>
    new Proxy(
      {},
      {
        get: (_target, component: string) => (props: Props & { children?: React.ReactNode }) => {
          rendered.push({ component, props });
          return React.createElement(React.Fragment, null, props.children);
        },
      },
    ),
}));

const TYPES = ['bar', 'line', 'area', 'pie', 'scatter', 'radar', 'composed'];
const ROWS = [
  { month: 'May', sales: 12, stroke: 'red', total: { cost: 7 }, 'net.value': 5 },
  { month: 'June', sales: 9, fill: '#fa0' },
];

function draw(config: Props) {
  rendered = [];
  renderToStaticMarkup(chartsRenderer.render(JSON.stringify(config)));
  const rows = rendered.map(({ props }) => props['data']).find(Array.isArray) as unknown[];
  const read = (key: string) => rendered.map(({ props }) => props[key]).find((value) => value !== undefined) as Read;
  const series = rendered.filter(({ component }) => /^(Bar|Line|Area|Pie|Scatter|Radar)$/.test(component));
  return { rows, read, series: series.map(({ props }) => props) };
}

describe('Chart renderer with recharts', () => {
  it.each(TYPES)('gives a %s chart rows with their fields in `row`, and their own `fill`', (type) => {
    const { rows } = draw({ type, data: ROWS, xKey: 'month', yKeys: ['sales'] });

    expect(rows).toEqual([{ row: ROWS[0] }, { row: ROWS[1], fill: '#fa0' }]);
  });

  it.each(TYPES)('reads the names and values of a %s chart from the fields of its rows', (type) => {
    const { rows, read, series } = draw({ type, data: ROWS, xKey: 'month', yKeys: ['sales'] });

    expect(rows.map(read(type === 'pie' ? 'nameKey' : 'dataKey'))).toEqual(['May', 'June']);
    expect(rows.map(series[0]['dataKey'] as Read)).toEqual([12, 9]);
    if (type !== 'pie') expect(series[0]['name']).toBe('sales');
  });

  it('reads a field by its name or by its path', () => {
    const { rows, series } = draw({ type: 'line', data: ROWS, xKey: 'month', yKeys: ['total.cost', 'net.value'] });

    expect(series.map(({ dataKey }) => (dataKey as Read)(rows[0]))).toEqual([7, 5]);
    expect((series[0]['dataKey'] as Read)(rows[1])).toBeUndefined();
  });

  it('reads a path with an index, and takes a field that is null for no value', () => {
    const data = [{ 'net.value': null, net: { value: 100 }, sales: [{ total: 12 }] }];
    const { rows, series } = draw({ type: 'line', data, xKey: 'month', yKeys: ['sales[0].total', 'net.value'] });

    expect(series.map(({ dataKey }) => (dataKey as Read)(rows[0]))).toEqual([12, null]);
  });

  it('draws an empty chart for data that is no list of rows', () => {
    expect(draw({ type: 'bar', data: { labels: ['May'] } }).rows).toEqual([]);
    expect(draw({ type: 'line', data: [null], yKeys: ['sales'] }).rows).toEqual([{ row: null }]);
  });
});
