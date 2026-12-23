/**
 * The flow renderer with @xyflow/react loaded: the nodes and edges it gives the library.
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { flowRenderer } from '../flow';

let flow: { nodes: unknown[]; edges: unknown[] };

jest.mock('../common/use-lazy-module', () => ({
  useLazyModule: () => {
    const ReactFlow = (props: typeof flow) => {
      flow = props;
      return null;
    };
    return { ReactFlow, Controls: () => null, MiniMap: () => null };
  },
}));

describe('Flow renderer with @xyflow/react', () => {
  it('gives nodes and edges their fields and style, but no attributes of their elements', () => {
    const node = { id: 'a', data: { label: 'Start' }, position: { x: 0, y: 0 } };
    const edge = { id: 'e', source: 'a', target: 'b', label: 'next' };
    const extra = { style: { opacity: 0.5 }, domAttributes: { title: 'more' } };
    const text = JSON.stringify({ nodes: [{ ...node, ...extra }], edges: [{ ...edge, ...extra }] });

    renderToStaticMarkup(React.createElement(React.Fragment, null, flowRenderer.render(text)));

    const style = expect.objectContaining({ opacity: 0.5 });
    expect(flow.nodes).toEqual([{ ...node, style }]);
    expect(flow.edges).toEqual([{ ...edge, style }]);
  });
});
