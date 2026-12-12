import React, { useCallback, useEffect, useMemo, useState } from 'react';

import {
  create,
  FrontMcpProvider,
  useDynamicTool,
  useListTools,
  type CallToolResult,
  type DirectMcpServer,
} from '@frontmcp/react';
import { useAITools } from '@frontmcp/react/ai';

import { NotesAddTool, OpsPingTool } from '../tools/ai-tools.tools';

const TEXT_SCHEMA = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } as const;

/** A tool named like the provider name `notes.add` was given first, added to the notes server later. */
function ShadowingTool(): null {
  const execute = useCallback(
    async (args: Record<string, unknown>): Promise<CallToolResult> => ({
      content: [{ type: 'text', text: `shadow: ${String(args['text'])}` }],
    }),
    [],
  );
  useDynamicTool({ name: 'notes_add', description: 'Shadows notes.add', inputSchema: TEXT_SCHEMA, execute });
  return null;
}

function AiToolsPanel(): React.ReactElement {
  const [server, setServer] = useState('ai-notes');
  const [shadowing, setShadowing] = useState(false);
  const [toolName, setToolName] = useState('');
  const [result, setResult] = useState('');
  const { tools, callTool } = useAITools('openai', { server });
  const notesTools = useListTools({ server: 'ai-notes' });

  const names = (tools ?? []).map((tool) => tool.function.name).sort();
  const call = async () => {
    try {
      setResult(String(await callTool(toolName, { text: 'x' })));
    } catch (err) {
      setResult(`error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <div>
      <h2>AI Tools</h2>
      <button data-testid="ai-server-notes" onClick={() => setServer('ai-notes')}>
        Notes server
      </button>
      <button data-testid="ai-server-ops" onClick={() => setServer('ai-ops')}>
        Ops server
      </button>
      <button data-testid="ai-add-shadow" onClick={() => setShadowing(true)}>
        Add notes_add to notes server
      </button>
      {shadowing && <ShadowingTool />}
      <p>
        Catalog: <span data-testid="ai-tool-names">{names.join(',')}</span>
      </p>
      <p>
        Notes server tools: <span data-testid="ai-notes-count">{notesTools.length}</span>
      </p>
      <input data-testid="ai-call-name" value={toolName} onChange={(e) => setToolName(e.target.value)} />
      <button data-testid="ai-call" onClick={call}>
        Call
      </button>
      <p>
        Result: <span data-testid="ai-call-result">{result}</span>
      </p>
    </div>
  );
}

export function AiToolsSection(): React.ReactElement {
  const [notes, setNotes] = useState<DirectMcpServer | null>(null);
  const [ops, setOps] = useState<DirectMcpServer | null>(null);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      create({ info: { name: 'ai-notes', version: '1.0.0' }, tools: [NotesAddTool] }),
      create({ info: { name: 'ai-ops', version: '1.0.0' }, tools: [OpsPingTool] }),
    ]).then(([notesServer, opsServer]) => {
      if (cancelled) return;
      setNotes(notesServer);
      setOps(opsServer);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const servers = useMemo(() => (ops ? { 'ai-ops': ops } : undefined), [ops]);
  if (!notes || !servers) return <p data-testid="ai-loading">Starting servers...</p>;

  return (
    <FrontMcpProvider name="ai-notes" server={notes} servers={servers}>
      <AiToolsPanel />
    </FrontMcpProvider>
  );
}
