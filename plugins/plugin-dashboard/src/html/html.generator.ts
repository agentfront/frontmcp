import type { DashboardPluginOptions } from '../dashboard.types';

/**
 * Escape a string for safe interpolation into JavaScript string literals.
 * Prevents XSS by escaping quotes, backslashes, and script-closing sequences.
 */
function escapeForJs(str: string): string {
  return str
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/"/g, '\\"')
    .replace(/</g, '\\x3c')
    .replace(/>/g, '\\x3e')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r');
}

/** Takes `?token=` out of the address bar and the history entry, before anything else loads. */
const HIDE_TOKEN_SCRIPT = `<script>
    const address = new URL(location.href);
    if (address.searchParams.has('token')) {
      address.searchParams.delete('token');
      history.replaceState(history.state, '', address);
    }
  </script>`;

/**
 * Generate the dashboard HTML page that loads UI from CDN and connects via MCP.
 *
 * The UI calls the dashboard.graph tool at the dashboard's MCP endpoint to get its data.
 */
/**
 * Build the dashboard page.
 *
 * The configured `auth.token` is deliberately NOT embedded here, and not put in
 * a query string: a URL token lands in access logs, `Referer` headers and
 * browser history (GHSA-rgxj-434m-vxh3). When `auth` is on, the page's MCP
 * client authenticates with the HttpOnly cookie the server sets with the page.
 *
 * @param mcpPath - where the dashboard's MCP endpoint is served (its scope's
 *   route, `/dashboard` unless the server has an `entryPath`), which `basePath`
 *   does not move. Defaults to `basePath`.
 */
export function generateDashboardHtml(options: DashboardPluginOptions, mcpPath: string = options.basePath): string {
  // Check if custom entrypoint is provided (external UI bundle)
  if (options.cdn.entrypoint) {
    return generateExternalEntrypointHtml(options, mcpPath);
  }

  // Generate inline dashboard UI
  return generateInlineDashboardHtml(options, mcpPath);
}

/**
 * Generate HTML that loads dashboard from an external CDN entrypoint.
 */
function generateExternalEntrypointHtml(options: DashboardPluginOptions, mcpPath: string): string {
  const { cdn } = options;
  const safeBasePath = escapeForJs(options.basePath);
  const safeMcpPath = escapeForJs(mcpPath);

  // Escape CDN URLs for safe interpolation
  const safeReact = escapeForJs(cdn.react);
  const safeReactDom = escapeForJs(cdn.reactDom);
  const safeReactDomClient = escapeForJs(cdn.reactDomClient);
  const safeReactJsxRuntime = escapeForJs(cdn.reactJsxRuntime);
  const safeXyflow = escapeForJs(cdn.xyflow);
  const safeDagre = escapeForJs(cdn.dagre);
  const safeXyflowCss = escapeForJs(cdn.xyflowCss);
  const safeEntrypoint = escapeForJs(cdn.entrypoint || '');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>FrontMCP Dashboard</title>
  ${HIDE_TOKEN_SCRIPT}
  <script type="importmap">
  {
    "imports": {
      "react": "${safeReact}",
      "react-dom": "${safeReactDom}",
      "react-dom/client": "${safeReactDomClient}",
      "react/jsx-runtime": "${safeReactJsxRuntime}",
      "@xyflow/react": "${safeXyflow}",
      "dagre": "${safeDagre}"
    }
  }
  </script>
  <link rel="stylesheet" href="${safeXyflowCss}" />
</head>
<body>
  <div id="root">Loading dashboard...</div>
  <script type="module">
    // Escape HTML for safe innerHTML usage
    function escapeHtml(str) {
      return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    // Dashboard configuration
    window.__FRONTMCP_DASHBOARD__ = {
      basePath: '${safeBasePath}',
      mcpPath: '${safeMcpPath}',
      sseUrl: '${safeMcpPath}/sse',
    };

    // Load external dashboard UI
    import('${safeEntrypoint}').then(mod => {
      if (mod.mount) {
        mod.mount(document.getElementById('root'), window.__FRONTMCP_DASHBOARD__);
      }
    }).catch(err => {
      document.getElementById('root').innerHTML =
        '<div style="color: red; padding: 20px;">Failed to load dashboard: ' + escapeHtml(err.message || 'Unknown error') + '</div>';
    });
  </script>
</body>
</html>`;
}

/**
 * Generate inline dashboard HTML with embedded React app.
 * It reads the graph with one call of the dashboard.graph tool.
 */
function generateInlineDashboardHtml(options: DashboardPluginOptions, mcpPath: string): string {
  const { cdn } = options;
  const safeBasePath = escapeForJs(options.basePath);
  const safeMcpPath = escapeForJs(mcpPath);

  // Escape CDN URLs for safe interpolation
  const safeReact = escapeForJs(cdn.react);
  const safeReactDom = escapeForJs(cdn.reactDom);
  const safeReactDomClient = escapeForJs(cdn.reactDomClient);
  const safeReactJsxRuntime = escapeForJs(cdn.reactJsxRuntime);
  const safeXyflow = escapeForJs(cdn.xyflow);
  const safeDagre = escapeForJs(cdn.dagre);
  const safeXyflowCss = escapeForJs(cdn.xyflowCss);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>FrontMCP Dashboard</title>
  ${HIDE_TOKEN_SCRIPT}

  <script type="importmap">
  {
    "imports": {
      "react": "${safeReact}",
      "react-dom": "${safeReactDom}",
      "react-dom/client": "${safeReactDomClient}",
      "react/jsx-runtime": "${safeReactJsxRuntime}",
      "@xyflow/react": "${safeXyflow}",
      "dagre": "${safeDagre}"
    }
  }
  </script>
  <!-- Declared before the stylesheet, so the reset ranks below React Flow 13's @layer xyflow -->
  <style>@layer reset, xyflow;</style>
  <link rel="stylesheet" href="${safeXyflowCss}" />

  <style>
    @layer reset {
      * { margin: 0; padding: 0; box-sizing: border-box; }
    }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: #0f172a;
      color: #e2e8f0;
    }
    #root { width: 100vw; height: 100vh; }

    .loading {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      height: 100vh;
      gap: 16px;
    }
    .loading-spinner {
      width: 40px;
      height: 40px;
      border: 3px solid #334155;
      border-top-color: #3b82f6;
      border-radius: 50%;
      animation: spin 1s linear infinite;
    }
    @keyframes spin { to { transform: rotate(360deg); } }

    .error {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      height: 100vh;
      gap: 12px;
      color: #f87171;
    }

    .header {
      position: fixed;
      top: 20px;
      left: 20px;
      background: #1e293b;
      padding: 16px 20px;
      border-radius: 12px;
      border: 1px solid #334155;
      z-index: 1000;
    }
    .header h1 {
      font-size: 18px;
      font-weight: 600;
      margin-bottom: 4px;
    }
    .header .stats {
      font-size: 13px;
      color: #94a3b8;
    }
    .header .status {
      font-size: 11px;
      margin-top: 8px;
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .status-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #22c55e;
    }
    .status-dot.disconnected { background: #ef4444; }
    .status-dot.connecting { background: #f59e0b; animation: pulse 1s ease-in-out infinite; }
    @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }

    .legend {
      position: fixed;
      bottom: 20px;
      left: 20px;
      background: #1e293b;
      padding: 16px;
      border-radius: 12px;
      border: 1px solid #334155;
      z-index: 1000;
      font-size: 12px;
    }
    .legend h3 {
      margin-bottom: 12px;
      font-size: 13px;
      color: #f1f5f9;
    }
    .legend-item {
      display: flex;
      align-items: center;
      margin-bottom: 6px;
      color: #94a3b8;
    }
    .legend-color {
      width: 16px;
      height: 16px;
      border-radius: 4px;
      margin-right: 8px;
      border: 2px solid;
    }

    .custom-node {
      padding: 10px 14px;
      border-radius: 8px;
      min-width: 140px;
      box-shadow: 0 4px 12px rgba(0,0,0,0.3);
    }
    .custom-node .node-type {
      font-size: 10px;
      text-transform: uppercase;
      margin-bottom: 4px;
      font-weight: 500;
      letter-spacing: 0.5px;
    }
    .custom-node .node-label {
      font-size: 13px;
      font-weight: 600;
      color: #f1f5f9;
    }
    .custom-node .node-desc {
      font-size: 10px;
      color: #94a3b8;
      margin-top: 3px;
      max-width: 160px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .react-flow__minimap { background: #1e293b !important; }
    .react-flow__controls button {
      background: #1e293b !important;
      border-color: #334155 !important;
      color: #e2e8f0 !important;
    }
    .react-flow__controls button:hover {
      background: #334155 !important;
    }
  </style>
</head>
<body>
  <div id="root">
    <div class="loading">
      <div class="loading-spinner"></div>
      <div>Connecting to server...</div>
    </div>
  </div>

  <script type="module">
    import React, { useMemo, useCallback, useState, useEffect } from 'react';
    import { createRoot } from 'react-dom/client';
    import {
      ReactFlow,
      ReactFlowProvider,
      Background,
      Controls,
      MiniMap,
      useNodesState,
      useEdgesState,
      Handle,
      Position
    } from '@xyflow/react';
    import dagre from 'dagre';

    // Configuration
    const config = {
      basePath: '${safeBasePath}',
      mcpPath: '${safeMcpPath}',
    };

    // Node styling config
    const nodeConfig = {
      server: { fill: '#312e81', stroke: '#6366f1', icon: '🖥️', textColor: '#a5b4fc' },
      scope: { fill: '#1e3a5f', stroke: '#3b82f6', icon: '📦', textColor: '#93c5fd' },
      app: { fill: '#14532d', stroke: '#22c55e', icon: '📱', textColor: '#86efac' },
      plugin: { fill: '#713f12', stroke: '#f59e0b', icon: '🔌', textColor: '#fcd34d' },
      adapter: { fill: '#7f1d1d', stroke: '#ef4444', icon: '🔗', textColor: '#fca5a5' },
      tool: { fill: '#164e63', stroke: '#06b6d4', icon: '🔧', textColor: '#67e8f9' },
      resource: { fill: '#312e81', stroke: '#8b5cf6', icon: '📄', textColor: '#c4b5fd' },
      'resource-template': { fill: '#4c1d95', stroke: '#a78bfa', icon: '📋', textColor: '#ddd6fe' },
      prompt: { fill: '#831843', stroke: '#ec4899', icon: '💬', textColor: '#f9a8d4' },
      auth: { fill: '#78350f', stroke: '#d97706', icon: '🛡️', textColor: '#fcd34d' },
    };

    // Custom node component
    function CustomNode({ data, type }) {
      const cfg = nodeConfig[type] || nodeConfig.tool;

      return React.createElement('div', {
        className: 'custom-node',
        style: { background: cfg.fill, border: '2px solid ' + cfg.stroke }
      },
        React.createElement(Handle, { type: 'target', position: Position.Top, style: { visibility: 'hidden' } }),
        React.createElement('div', { className: 'node-type', style: { color: cfg.textColor } },
          cfg.icon + ' ' + type
        ),
        React.createElement('div', { className: 'node-label' }, data.label),
        data.description && React.createElement('div', { className: 'node-desc' }, data.description),
        React.createElement(Handle, { type: 'source', position: Position.Bottom, style: { visibility: 'hidden' } })
      );
    }

    // Create node types
    const nodeTypes = {};
    Object.keys(nodeConfig).forEach(type => {
      nodeTypes[type] = (props) => CustomNode({ ...props, type });
    });

    // Layout with Dagre
    function layoutGraph(graphData) {
      const g = new dagre.graphlib.Graph();
      g.setGraph({ rankdir: 'TB', nodesep: 50, ranksep: 80 });
      g.setDefaultEdgeLabel(() => ({}));

      graphData.nodes.forEach(node => {
        g.setNode(node.id, { width: 160, height: 60 });
      });

      graphData.edges.forEach(edge => {
        g.setEdge(edge.source, edge.target);
      });

      dagre.layout(g);

      const nodes = graphData.nodes.map(node => {
        const pos = g.node(node.id);
        return {
          id: node.id,
          type: node.type,
          position: { x: pos.x - 80, y: pos.y - 30 },
          data: { label: node.label, ...node.data },
        };
      });

      const edges = graphData.edges.map(edge => ({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        type: 'smoothstep',
        style: { stroke: '#475569', strokeWidth: 1.5 },
        markerEnd: { type: 'arrowclosed', color: '#475569' },
      }));

      return { nodes, edges };
    }

    /**
     * Call a tool of the dashboard's MCP endpoint in one request of protocol 2026-07-28, which every host serves
     * without a session. The page's cookie goes with it; the page holds no token.
     */
    async function callTool(name, args) {
      const protocolVersion = '2026-07-28';
      const signal = AbortSignal.timeout(10000);
      const response = await fetch(config.mcpPath, {
        method: 'POST',
        credentials: 'same-origin',
        signal,
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'MCP-Protocol-Version': protocolVersion,
          'Mcp-Method': 'tools/call',
          'Mcp-Name': name
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name,
            arguments: args,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': protocolVersion,
              'io.modelcontextprotocol/clientInfo': { name: 'frontmcp-dashboard', version: '1.0.0' },
              'io.modelcontextprotocol/clientCapabilities': {}
            }
          }
        })
      });
      const answer = await response.json().catch(() => signal.throwIfAborted());
      const content = answer?.result?.content?.[0];
      if (answer?.error || answer?.result?.isError || content?.type !== 'text') {
        const reason = answer?.error?.message ?? content?.text;
        throw new Error(reason || 'The dashboard answered HTTP ' + response.status);
      }
      return JSON.parse(content.text);
    }

    // Main App
    function DashboardApp() {
      const [status, setStatus] = useState('loading');
      const [error, setError] = useState(null);
      const [graphData, setGraphData] = useState(null);
      const [nodes, setNodes, onNodesChange] = useNodesState([]);
      const [edges, setEdges, onEdgesChange] = useEdgesState([]);

      useEffect(() => {
        async function init() {
          try {
            setStatus('connecting');
            const data = await callTool('dashboard.graph', {});

            setGraphData(data);
            setStatus('connected');

            const { nodes: layoutNodes, edges: layoutEdges } = layoutGraph(data);
            setNodes(layoutNodes);
            setEdges(layoutEdges);
          } catch (err) {
            setStatus('error');
            setError(err.message);
          }
        }

        init();
      }, []);

      if (error) {
        return React.createElement('div', { className: 'error' },
          React.createElement('div', { style: { fontSize: 48 } }, '⚠️'),
          React.createElement('div', { style: { fontSize: 18, fontWeight: 600 } }, 'Connection Failed'),
          React.createElement('div', { style: { color: '#94a3b8' } }, error)
        );
      }

      if (!graphData) {
        return React.createElement('div', { className: 'loading' },
          React.createElement('div', { className: 'loading-spinner' }),
          React.createElement('div', null, 'Loading graph data...')
        );
      }

      return React.createElement('div', { style: { width: '100%', height: '100%' } },
        React.createElement('div', { className: 'header' },
          React.createElement('h1', null, graphData.metadata.serverName),
          React.createElement('div', { className: 'stats' },
            graphData.metadata.nodeCount + ' nodes · ' + graphData.metadata.edgeCount + ' edges'
          ),
          React.createElement('div', { className: 'status' },
            React.createElement('span', {
              className: 'status-dot' + (status !== 'connected' ? ' ' + status : '')
            }),
            status === 'connected' ? 'Connected' : status
          )
        ),

        React.createElement('div', { className: 'legend' },
          React.createElement('h3', null, 'Node Types'),
          ...Object.entries(nodeConfig).slice(0, 6).map(([type, cfg]) =>
            React.createElement('div', { key: type, className: 'legend-item' },
              React.createElement('div', {
                className: 'legend-color',
                style: { background: cfg.fill, borderColor: cfg.stroke }
              }),
              cfg.icon + ' ' + type
            )
          )
        ),

        React.createElement(ReactFlow, {
          nodes,
          edges,
          onNodesChange,
          onEdgesChange,
          nodeTypes,
          fitView: true,
          // 13 reads a bare number as pixels; 8% is what 0.2 gave in 12
          fitViewOptions: { padding: '8%' },
          // 12's default; 13 follows the system color scheme
          forceColorMode: 'light',
          minZoom: 0.1,
          maxZoom: 2,
        },
          React.createElement(Background, { color: '#334155', gap: 20 }),
          React.createElement(Controls),
          React.createElement(MiniMap, {
            nodeColor: (n) => nodeConfig[n.type]?.stroke || '#475569',
            maskColor: 'rgba(15, 23, 42, 0.8)'
          })
        )
      );
    }

    // Mount
    const root = createRoot(document.getElementById('root'));
    root.render(
      React.createElement(ReactFlowProvider, null,
        React.createElement(DashboardApp)
      )
    );
  </script>
</body>
</html>`;
}
