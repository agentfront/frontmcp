---
name: widget-resource-mode-unset
constraint: 'Leave `ui.resourceMode` unset: the page has React in it, and shows in every MCP Apps host.'
severity: recommended
---

# Rule: leave `ui.resourceMode` unset by default

## The rule

The page of a `{ file }` widget has everything in it, React included (`resourceMode: 'inline'`, the default since 2.0). Leave the field unset unless you have a specific reason to load React from a CDN.

## Good

```typescript
@Tool({
  // …
  ui: {
    template: { file: widgetPath },
  },
})
```

## Bad (without justification)

```typescript
// ❌ the widget needs esm.sh: a host that allows no other hosts shows only "Loading widget…"
ui: { template: { file: widgetPath }, resourceMode: 'cdn' }
```

## When to override (with justification)

- **Set `'cdn'`** when every client of the server lets a widget load scripts from `https://esm.sh`, and a smaller page matters more than showing everywhere. FrontMCP then declares the host in the resource's `_meta.ui.csp.resourceDomains`; a host may still refuse it.

## Why

- **MCP Apps hosts block what the page doesn't declare.** ChatGPT and Claude load the widget into a frame with a Content-Security-Policy built from the resource's `_meta.ui.csp`.
- **The page is loaded once.** A `{ file }` widget is one page for every call, so its size (about 270 KB with React) is not paid per call.

## Verification

```bash
# Find ui blocks with an explicit resourceMode, and review each for its reason
grep -rE "resourceMode:\s*'(cdn|inline)'" src/**/*.tool.ts
```

## See also

- [`references/ui-widgets.md`](../references/ui-widgets.md)
- [`examples/23-tool-with-ui-filesource-tsx`](../examples/23-tool-with-ui-filesource-tsx.md)
