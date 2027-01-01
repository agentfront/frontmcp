/** How much the parts of a value that stand in several places may come to when each place is written out. */
export interface RepeatLimits {
  /** Values: objects, lists, and what is in them. */
  maxValues: number;
  /** Characters of texts and names. */
  maxText: number;
}

/** The limits of `loadYaml`, which are those of `mcp-from-openapi` for an OpenAPI document. */
export const YAML_REPEAT_LIMITS: RepeatLimits = { maxValues: 500_000, maxText: 50_000_000 };

interface Size {
  values: number;
  text: number;
}

/**
 * Why a value is too large when it is written out, as JSON for example, or undefined when it is not. What stands in a
 * second place counts: an object or a list with all that is in it, and the characters of a text or of a name, whether a
 * YAML alias (`*name`) or code repeats it, or it is written twice. The value itself can have any size, and a part that
 * contains itself is not followed. Each part is read once.
 */
export function repeatProblem(root: unknown, { maxValues, maxText }: RepeatLimits): string | undefined {
  if (!isObject(root)) return undefined;
  const sizes = new Map<object, Size>();
  const texts = new Set<string>();
  const repeated: Size = { values: 0, text: 0 };
  const countText = (text: string): number => {
    if (texts.has(text)) repeated.text += text.length;
    else texts.add(text);
    return text.length;
  };
  const frameOf = (node: object) => {
    // Bytes (`!!binary`) are one value
    if (ArrayBuffer.isView(node)) return { node, children: [], next: 0, values: 1, text: node.byteLength };
    const text = Array.isArray(node) ? 0 : Object.keys(node).reduce((length, name) => length + countText(name), 0);
    return { node, children: Object.values(node) as unknown[], next: 0, values: 1, text };
  };
  const open = [frameOf(root)];
  const onPath = new Set<object>([root]);
  for (let frame = open.at(-1); frame !== undefined; frame = open.at(-1)) {
    if (repeated.values > maxValues) return `its repeated parts come to more than ${maxValues} values`;
    if (repeated.text > maxText) return `its repeated parts come to more than ${maxText} characters`;
    if (frame.next === frame.children.length) {
      open.pop();
      onPath.delete(frame.node);
      sizes.set(frame.node, { values: frame.values, text: frame.text });
      const holder = open.at(-1);
      if (holder) {
        holder.values += frame.values;
        holder.text += frame.text;
      }
      continue;
    }
    const child = frame.children[frame.next++];
    if (!isObject(child)) {
      frame.values += 1;
      if (typeof child === 'string') frame.text += countText(child);
      continue;
    }
    const known = sizes.get(child);
    if (known) {
      frame.values += known.values;
      frame.text += known.text;
      repeated.values += known.values;
      repeated.text += known.text;
    } else if (!onPath.has(child)) {
      onPath.add(child);
      open.push(frameOf(child));
    }
  }
  return undefined;
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}
