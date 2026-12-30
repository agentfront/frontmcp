/** Styles of the box an output is shown in: nothing in it is drawn or clicked outside, and what is wider scrolls. */
export const OUTPUT_BOX_STYLES = { contain: 'paint', overflow: 'auto' } as const;

/** Elements that act outside the box of the output they are in: a style sheet, a form, or a document of its own. */
export const FORBIDDEN_OUTPUT_TAGS = ['style', 'link', 'form', 'iframe', 'frame', 'frameset', 'object', 'embed'];

/** Attributes that call a tool through the widget bridge, or act on an element elsewhere in the page. */
export const FORBIDDEN_OUTPUT_ATTRIBUTES = [
  'data-tool-call',
  'data-tool-args',
  'for',
  'form',
  'formaction',
  'popover',
  'popovertarget',
  'popovertargetaction',
  'command',
  'commandfor',
];
