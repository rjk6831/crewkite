import type { TokenSource } from '@crewkite/contracts';
import { cssBlocks, leftOut, placeOf, readBlocks } from './css.ts';
import {
  type FormatFile,
  type FormatRead,
  FormatRefusal,
  type Found,
  Reading,
  resolvedOf,
} from './model.ts';
import {
  cssComment,
  dashed,
  MAX_VALUE_LENGTH,
  readCssValue,
  TOO_LONG,
  writableCss,
} from './values.ts';

// The shadcn/ui theme: its documented variables in :root and .dark, each the color token of the
// same name, such as --primary-foreground for color.primary-foreground. --radius is radius.lg,
// since shadcn/ui derives its other radii from it. The theme holds plain values only, so a
// reference is written as its value with the token it names in a comment, and the reader reads
// values. Only the default modes and the dark theme have a place in the file. The @theme inline
// block maps the variables to Tailwind and is written for a drop-in file, and the reader passes it
// by. A value written as bare HSL channels, the form shadcn/ui used before Tailwind 4, reads as
// hsl().

export const SHADCN_COLORS = [
  'background',
  'foreground',
  'card',
  'card-foreground',
  'popover',
  'popover-foreground',
  'primary',
  'primary-foreground',
  'secondary',
  'secondary-foreground',
  'muted',
  'muted-foreground',
  'accent',
  'accent-foreground',
  'destructive',
  'destructive-foreground',
  'border',
  'input',
  'ring',
  'chart-1',
  'chart-2',
  'chart-3',
  'chart-4',
  'chart-5',
  'sidebar',
  'sidebar-foreground',
  'sidebar-primary',
  'sidebar-primary-foreground',
  'sidebar-accent',
  'sidebar-accent-foreground',
  'sidebar-border',
  'sidebar-ring',
];
const COLORS = new Set(SHADCN_COLORS);
const RADIUS = 'radius.lg';
const CHANNELS = /^-?[\d.]+(?:deg)?\s+[\d.]+%\s+[\d.]+%(?:\s*\/\s*[\d.]+%?)?$/;

export function readShadcn(files: readonly FormatFile[]): FormatRead {
  const reading = new Reading();
  const blocks = files.flatMap((file) => cssBlocks(file.text));
  const themed = blocks.filter((block) => !/^@theme\b/.test(block.prelude));
  if (!themed.some((block) => 'base' in placeOf(block)))
    throw new FormatRefusal('The file has no :root rule with shadcn/ui variables.');
  const { base, layers, defaults } = readBlocks(
    themed,
    reading,
    ({ property, value, description }) => {
      if (!property.startsWith('--')) return undefined;
      const name = property.slice(2);
      const own = { key: name, at: property };
      const text = description ? { $description: description } : {};
      if (name === 'radius') {
        const parsed = readCssValue('radius', 'lg', value);
        return {
          ...own,
          group: 'radius',
          names: ['lg'],
          value: 'token' in parsed ? { token: parsed.token, ...text } : parsed,
        } satisfies Found;
      }
      if (!COLORS.has(name))
        return {
          ...own,
          names: [],
          value: {
            reason:
              'is not a shadcn/ui theme variable. Import the file as CSS variables to keep it.',
          },
        };
      if (value.length > MAX_VALUE_LENGTH)
        return { ...own, names: [name], value: { reason: TOO_LONG } };
      let written = value;
      if (CHANNELS.test(value.trim())) {
        written = `hsl(${value.trim()})`;
        reading.repair(property, `The bare channels ${value.trim()} read as ${written}.`);
      }
      const parsed = readCssValue('color', name, written);
      return {
        ...own,
        group: 'color',
        names: [name],
        value: 'token' in parsed ? { token: parsed.token, ...text } : parsed,
      } satisfies Found;
    },
  );
  return reading.build(base, layers, defaults);
}

/**
 * The shadcn/ui variables a selection of modes gives, by name, each with its comment. A color CSS
 * cannot hold is left out, and `left` says why.
 */
function variables(source: TokenSource, selection: Record<string, string>, left: string[]) {
  const out = new Map<string, { text: string; description?: string; refers?: string }>();
  for (const { path, token, description, refers } of resolvedOf(source, selection)) {
    const name =
      path === RADIUS ? 'radius' : path.startsWith('color.') ? dashed(path.slice(6)) : '';
    if (name !== 'radius' && !COLORS.has(name)) continue;
    const text = writableCss(token);
    if (text === undefined) left.push(leftOut(path, token));
    else
      out.set(name, {
        text,
        ...(description ? { description } : {}),
        ...(refers ? { refers } : {}),
      });
  }
  return out;
}

// The dark block leaves descriptions to :root, so a value it sets keeps the base's description.
const lines = (
  values: Map<string, { text: string; description?: string; refers?: string }>,
  describe: boolean,
) =>
  [...values].flatMap(([name, { text, description, refers }]) => [
    ...(describe && description ? [`  ${cssComment(description)}`] : []),
    `  --${name}: ${text};${refers ? ` /* {${refers}} */` : ''}`,
  ]);

export function writeShadcn(source: TokenSource): FormatFile[] {
  const left: string[] = [];
  const light = variables(source, {}, left);
  const order = ['radius', ...SHADCN_COLORS].filter((name) => light.has(name));
  const root = new Map(order.map((name) => [name, light.get(name) as { text: string }]));
  const blocks = [[':root {', ...lines(root, true), '}'].join('\n')];
  const theme = source.modifiers?.theme;
  if (theme && theme.default !== 'dark') {
    const dark = variables(source, { theme: 'dark' }, left);
    const changed = new Map(
      order.flatMap((name) => {
        const value = dark.get(name);
        return value && value.text !== light.get(name)?.text ? [[name, value] as const] : [];
      }),
    );
    if (changed.size > 0) blocks.push(['.dark {', ...lines(changed, false), '}'].join('\n'));
  }
  const mapped = order
    .filter((name) => name !== 'radius')
    .map((name) => `  --color-${name}: var(--${name});`);
  if (light.has('radius'))
    mapped.push(
      '  --radius-sm: calc(var(--radius) - 4px);',
      '  --radius-md: calc(var(--radius) - 2px);',
      '  --radius-lg: var(--radius);',
      '  --radius-xl: calc(var(--radius) + 4px);',
    );
  if (mapped.length > 0) blocks.push(['@theme inline {', ...mapped, '}'].join('\n'));
  const notes = [...new Set(left)].map(cssComment);
  return [{ path: 'globals.css', text: `${[...notes, ...blocks].join('\n\n')}\n` }];
}
