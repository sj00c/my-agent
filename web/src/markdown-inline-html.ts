import type { Nodes, Root } from 'mdast';

/** Inline HTML that model output uses for layout inside Markdown (e.g. `<br>` in table cells); everything else stays literal text. */
const INLINE_TAGS = new Set(['b', 'strong', 'i', 'em', 'u', 's', 'del', 'sub', 'sup', 'mark', 'kbd', 'small', 'code']);

/**
 * Turns `<br>` into a line break and a whitelisted open/close tag pair within one paragraph or table cell into that element.
 * Raw HTML is never passed through: no attributes are kept and any other tag remains visible as text.
 */
export function remarkInlineHtml() {
  return (tree: Root) => {
    const walk = (parent: Extract<Nodes, { children: unknown }>) => {
      const children = parent.children as Nodes[];
      for (let index = 0; index < children.length; index++) {
        const child = children[index];
        if (child.type === 'html') {
          const value = child.value.trim();
          if (/^<br\s*\/?>$/i.test(value)) { children[index] = { type: 'break', position: child.position }; continue; }
          const open = /^<([a-z]+)>$/i.exec(value)?.[1]?.toLowerCase();
          if (open && INLINE_TAGS.has(open)) {
            const close = children.findIndex((node, at) => at > index && node.type === 'html' && node.value.trim().toLowerCase() === `</${open}>`);
            if (close > index) {
              const inner = children.slice(index + 1, close) as never[];
              const wrapper = { type: 'emphasis', children: inner, data: { hName: open } } as unknown as Nodes;
              children.splice(index, close - index + 1, wrapper);
              walk(wrapper as Extract<Nodes, { children: unknown }>);
              continue;
            }
          }
        }
        if ('children' in child) walk(child);
      }
    };
    walk(tree);
  };
}
