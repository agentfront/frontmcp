import { runInNewContext } from 'node:vm';

/** An element as the page's script creates it with `React.createElement()`. */
interface PageElement {
  type: string | ((props: Record<string, unknown>) => PageElement);
  props: Record<string, unknown>;
  children: unknown[];
}

/** The tags of what the page shows, and its text, a graph's node labels included. */
export interface ShownPage {
  text: string;
  tags: string[];
}

const PAGE_SCRIPT = /<script type="module"[^>]*>([\s\S]*?)<\/script>/;
const IMPORT_STATEMENTS = /^\s*import [^;]*;$/gm;
const LOADING_TEXT = 'Loading graph data...';

function show(node: unknown, shown: ShownPage): ShownPage {
  if (typeof node === 'string') shown.text += `${node}\n`;
  if (!node || typeof node !== 'object') return shown;
  const { type, props, children } = node as PageElement;
  if (typeof type === 'function') return show(type(props), shown);
  shown.tags.push(type);
  for (const { data } of (props['nodes'] ?? []) as Array<{ data: { label: string } }>) shown.text += `${data.label}\n`;
  children.forEach((child) => show(child, shown));
  return shown;
}

/**
 * Runs the script of the dashboard page as a browser does, with stand-ins for the libraries it loads from the CDN and
 * `fetchFromPage` for its requests. Resolves with what the page shows once it has its graph or an error.
 */
export async function runDashboardPage(
  html: string,
  fetchFromPage: typeof fetch,
  abortSignal: Pick<typeof AbortSignal, 'timeout'> = AbortSignal,
): Promise<ShownPage> {
  const script = PAGE_SCRIPT.exec(html)?.[1].replace(IMPORT_STATEMENTS, '');
  if (!script) throw new Error('the page has no module script');

  const states: unknown[] = [];
  let stateIndex = 0;
  let effect: (() => void) | undefined;
  let root: PageElement | undefined;
  const useState = (initial: unknown) => {
    const index = stateIndex++;
    if (!(index in states)) states[index] = initial;
    return [states[index], (value: unknown) => (states[index] = value)];
  };
  const libraries = {
    React: {
      createElement: (type: PageElement['type'], props: Record<string, unknown> | null, ...children: unknown[]) => ({
        type,
        props: props ?? {},
        children,
      }),
    },
    useState,
    useNodesState: useState,
    useEdgesState: useState,
    useEffect: (run: () => void) => (effect ??= run),
    createRoot: () => ({ render: (element: PageElement) => (root = element) }),
    ...{ ReactFlow: 'react-flow', ReactFlowProvider: 'provider', Background: 'background', Controls: 'controls' },
    ...{ MiniMap: 'minimap', Handle: 'handle', Position: {} },
    dagre: {
      graphlib: {
        Graph: class {
          setGraph = () => undefined;
          setDefaultEdgeLabel = () => undefined;
          setNode = () => undefined;
          setEdge = () => undefined;
          node = () => ({ x: 0, y: 0 });
        },
      },
      layout: () => undefined,
    },
  };
  runInNewContext(script, {
    ...libraries,
    fetch: fetchFromPage,
    AbortSignal: abortSignal,
    document: { getElementById: () => ({}) },
  });

  const render = (): ShownPage => {
    stateIndex = 0;
    return show(root, { text: '', tags: [] });
  };
  render();
  effect?.();
  for (let attempt = 0; attempt < 500; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const shown = render();
    if (!shown.text.includes(LOADING_TEXT)) return shown;
  }
  throw new Error('the page did not finish loading');
}
