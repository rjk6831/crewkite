import type { Token, TokenSource } from '@crewkite/contracts';
import { type FormatFile, GENERATED, modeSelections, resolvedOf, uniqueNames } from './model.ts';
import { blockText, camel, cssText, weightOf } from './values.ts';

// A TypeScript module: one `as const` object for the default modes, and one for each context that
// changes a value, with every other modifier at its default. Values are resolved, since an object
// literal cannot point into itself, and a value that came from a reference names it in a comment.
// Sizes, durations, curves and shadows are CSS text, ready for a style object.

type Leaf = { value: string; refers?: string; description?: string };
type Tree = Map<string, Tree | Leaf>;
const isLeaf = (node: Tree | Leaf): node is Leaf => !(node instanceof Map);

const key = (name: string) => (/^[A-Za-z_$][\w$]*$/.test(name) ? name : `'${name}'`);

function tsValue(token: Token): string {
  if (token.$type === 'number') return String(token.$value);
  if (token.$type === 'fontWeight') return String(weightOf(token.$value));
  return JSON.stringify(cssText(token));
}

function lines(tree: Tree, indent: string): string[] {
  return [...tree].flatMap(([name, node]) => {
    if (!isLeaf(node))
      return [`${indent}${key(name)}: {`, ...lines(node, `${indent}  `), `${indent}},`];
    return [
      ...(node.description ? [`${indent}/** ${blockText(node.description)} */`] : []),
      `${indent}${key(name)}: ${node.value},${node.refers ? ` // {${node.refers}}` : ''}`,
    ];
  });
}

function object(source: TokenSource, selection: Record<string, string>): string[] {
  const tree: Tree = new Map();
  for (const { path, token, refers, description } of resolvedOf(source, selection)) {
    const names = path.split('.');
    const last = names.pop() as string;
    let node = tree;
    for (const name of names) {
      const next = node.get(name);
      if (next && !isLeaf(next)) node = next;
      else {
        const child: Tree = new Map();
        node.set(name, child);
        node = child;
      }
    }
    node.set(last, {
      value: tsValue(token),
      ...(refers ? { refers } : {}),
      ...(description ? { description } : {}),
    });
  }
  return lines(tree, '  ');
}

export function writeTypescript(source: TokenSource): FormatFile[] {
  const modes = uniqueNames(modeSelections(source), (path) => camel(path));
  const blocks = [
    ...modes.clashes.map((clash) => [`// ${clash}`]),
    ['/** The default modes. */', 'export const tokens = {', ...object(source, {}), '} as const;'],
    ...modes.kept.map((mode) => [
      `/** ${mode.path.replace('-', ' ')}, every other mode at its default. */`,
      `export const ${mode.name} = {`,
      ...object(source, mode.selection),
      '} as const;',
    ]),
    ['export type Tokens = typeof tokens;'],
  ];
  const text = [GENERATED, ...blocks.map((block) => block.join('\n'))].join('\n\n');
  return [{ path: 'tokens.ts', text: `${text}\n` }];
}
