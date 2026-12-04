import {
  type DesignToken,
  flattenTokens,
  type TokenGroup,
  type TokenSource,
  type TokenType,
} from '@crewkite/contracts';
import { isLiteralObject, type Literal, LiteralReader, UNREAD } from '../import.ts';
import {
  cssBlocks,
  cssFound,
  cssRefused,
  cssValue,
  declarations,
  modeRules,
  placeOf,
  readBlocks,
} from './css.ts';
import {
  contextsOf,
  type FormatFile,
  type FormatRead,
  FormatRefusal,
  type Found,
  leftOutOf,
  Reading,
  uniqueNames,
} from './model.ts';
import { cssComment, dashed, familyText, readCssValue } from './values.ts';

// A Tailwind theme. The written form is Tailwind 4's @theme block, where each token takes the
// namespace its type has: --color-*, --font-* for families, --font-weight-*, --text-* for sizes,
// --leading-*, --spacing-*, --radius-*, --shadow-*, --ease-* and --duration-*. Modes are plain
// rules after it, as in the CSS format, and a theme modifier adds a dark variant that follows
// [data-theme="dark"]. The reader takes @theme blocks and :root as the base, and the theme object
// of a Tailwind 3 config, read as text, as the existing import reads it.
//
// A type token's name drops the namespace word, so --font-weight-bold is type.bold. When two
// namespaces give one name, as --font-weight-normal and --leading-normal do, the second keeps its
// namespace word, type.leading-normal, and a note says so.

const NAMESPACES: [string, TokenGroup, TokenType][] = [
  ['font-weight', 'type', 'fontWeight'],
  ['font', 'type', 'fontFamily'],
  ['text', 'type', 'dimension'],
  ['leading', 'type', 'number'],
  ['color', 'color', 'color'],
  ['spacing', 'spacing', 'dimension'],
  ['radius', 'radius', 'dimension'],
  ['shadow', 'shadow', 'shadow'],
  ['duration', 'motion', 'duration'],
  ['ease', 'motion', 'cubicBezier'],
];
/** Tailwind namespaces that hold nothing a CrewKite group does. */
const ELSEWHERE = [
  'text-shadow',
  'inset-shadow',
  'drop-shadow',
  'breakpoint',
  'container',
  'tracking',
  'blur',
  'perspective',
  'aspect',
  'animate',
  'default',
];

const namespaceOf = (group: TokenGroup, type: string) =>
  NAMESPACES.find(([, own, kind]) => own === group && kind === type)?.[0] ?? group;

/** The Tailwind variable for a token. */
function variableOf(path: string, type: string): string {
  const group = path.slice(0, path.indexOf('.')) as TokenGroup;
  return `--${namespaceOf(group, type)}-${dashed(path.slice(group.length + 1))}`;
}

/** Names already taken in each group, so a second namespace that gives one keeps its word. */
class Names {
  private readonly taken = new Set<string>();
  private readonly chosen = new Map<string, string>();
  private readonly reading: Reading;
  constructor(reading: Reading) {
    this.reading = reading;
  }

  name(group: TokenGroup, namespace: string, rest: string, key: string, at: string): string {
    const known = this.chosen.get(key);
    if (known !== undefined) return known;
    let name = rest;
    if (this.taken.has(`${group}.${rest}`)) {
      name = `${namespace}-${rest}`;
      this.reading.repair(at, `${group}.${rest} is taken, so this reads as ${group}.${name}.`);
    }
    this.taken.add(`${group}.${name}`);
    this.chosen.set(key, name);
    return name;
  }
}

function readTheme(text: string, reading: Reading): FormatRead {
  const names = new Names(reading);
  const blocks = cssBlocks(text);
  const theme = (block: (typeof blocks)[number]) =>
    (/^@theme\b/.test(block.prelude) && block.atRules.length === 0) || 'base' in placeOf(block);
  const { base, layers, defaults } = readBlocks(
    blocks,
    reading,
    (declaration): Found | undefined => {
      if (!declaration.property.startsWith('--')) return undefined;
      const name = declaration.property.slice(2);
      const refused = (reason: string): Found => ({
        key: name,
        at: declaration.property,
        names: [],
        value: { reason },
      });
      const elsewhere = ELSEWHERE.find((word) => name === word || name.startsWith(`${word}-`));
      if (elsewhere)
        return refused(`is in Tailwind's ${elsewhere} namespace, which has no CrewKite group.`);
      const match = NAMESPACES.find(([word]) => name === word || name.startsWith(`${word}-`));
      if (!match) return refused('is not in a Tailwind theme namespace CrewKite reads.');
      const [word, group, type] = match;
      const rest = name.slice(word.length + 1);
      if (!rest) return refused(`names Tailwind's ${word} namespace and no token in it.`);
      if (rest.includes('--'))
        return refused('is a Tailwind sub-property, which CrewKite does not hold.');
      if (rest === '*') return refused(`resets Tailwind's ${word} namespace and sets no token.`);
      const own =
        group === 'type' ? names.name(group, word, rest, name, declaration.property) : rest;
      return cssFound(declaration, group, own, reading, type);
    },
    theme,
  );
  return reading.build(base, layers, defaults);
}

// Tailwind 3 config sections, the group each fills and the type it states.
const CONFIG: Record<string, [TokenGroup, TokenType | undefined, string]> = {
  colors: ['color', 'color', 'color'],
  spacing: ['spacing', 'dimension', 'spacing'],
  borderRadius: ['radius', 'dimension', 'radius'],
  boxShadow: ['shadow', 'shadow', 'shadow'],
  fontFamily: ['type', 'fontFamily', 'font'],
  fontSize: ['type', 'dimension', 'text'],
  fontWeight: ['type', 'fontWeight', 'font-weight'],
  lineHeight: ['type', 'number', 'leading'],
  transitionDuration: ['motion', 'duration', 'duration'],
  transitionTimingFunction: ['motion', 'cubicBezier', 'ease'],
};

function leaves(value: Literal, path: string[]): [string[], Literal][] {
  if (!isLiteralObject(value)) return [[path, value]];
  return Object.entries(value).flatMap(([key, child]) => leaves(child, [...path, key]));
}

/** A config value as the CSS text it stands for. fontSize may be [size, line height]. */
function configText(section: string, value: Literal): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  if (!Array.isArray(value)) return undefined;
  const first = value[0];
  if (section === 'fontSize') return typeof first === 'string' ? first : undefined;
  const list = Array.isArray(first) ? first : value;
  return section === 'fontFamily' && list.every((name) => typeof name === 'string')
    ? familyText(list as string[])
    : undefined;
}

function readConfig(text: string, reading: Reading): FormatRead {
  const start = /\btheme\s*:\s*\{/.exec(text);
  const reader = new LiteralReader(text);
  if (start) reader.at = start.index + start[0].length - 1;
  const theme = start ? reader.value() : UNREAD;
  if (!isLiteralObject(theme))
    throw new FormatRefusal(
      'The file has no @theme block and no Tailwind config theme written as plain values.',
    );
  if (reader.unread > 0)
    reading.skip(
      'theme',
      `holds ${reader.unread} entries written as spreads, functions or computed keys, which are not plain values.`,
    );
  const names = new Names(reading);
  const found: Found[] = [];
  // theme.extend wins over theme under the same name, so it is read first and the first is kept.
  const { extend, ...own } = theme;
  for (const [part, sections] of [
    ['theme.extend', extend],
    ['theme', own],
  ] as const) {
    if (!isLiteralObject(sections)) continue;
    for (const [section, content] of Object.entries(sections)) {
      const target = CONFIG[section];
      if (!target) {
        reading.skip(`${part}.${section}`, 'has no CrewKite group.');
        continue;
      }
      const [group, type, word] = target;
      for (const [path, leaf] of leaves(content, [])) {
        const at = `${part}.${section}.${path.join('.')}`;
        const key = `${section}.${path.join('.')}`;
        let parts = path;
        if (parts.some((name) => name.includes('.'))) {
          parts = parts.map((name) => name.replaceAll('.', '_'));
          reading.repair(
            at,
            `The name reads as ${parts.join('.')}, since a token name holds no dot.`,
          );
        }
        if (group === 'type') parts = [names.name(group, word, parts.join('-'), key, at)];
        const written = leaf === UNREAD ? undefined : configText(section, leaf);
        if (written === undefined) {
          found.push({ key, at, group, names: parts, value: { reason: 'is not a plain value.' } });
          continue;
        }
        const parsed = readCssValue(group, parts.at(-1) ?? '', written, type);
        if ('token' in parsed && parsed.repaired) reading.repair(at, parsed.repaired);
        found.push({
          key,
          at,
          group,
          names: parts,
          value: 'token' in parsed ? { token: parsed.token } : parsed,
        });
      }
    }
  }
  return reading.build(found);
}

export function readTailwind(files: readonly FormatFile[]): FormatRead {
  const reading = new Reading();
  const [file, ...rest] = files;
  if (!file) throw new FormatRefusal('No file was given.');
  for (const other of rest) reading.skip(other.path, 'is not read. A Tailwind theme is one file.');
  return /@theme\b/.test(file.text)
    ? readTheme(file.text, reading)
    : readConfig(file.text, reading);
}

export function writeTailwind(source: TokenSource): FormatFile[] {
  const flat = flattenTokens(source.tokens);
  const types = new Map(flat.map(({ path, token }) => [path, token.$type as string]));
  const { kept, clashes } = uniqueNames(flat, (path) => variableOf(path, types.get(path) ?? ''));
  const { held, noteOf } = leftOutOf(kept, cssRefused);
  const names = new Map(held.map((flat) => [flat.path, flat.name]));
  const name = (path: string) => names.get(path) ?? `--${dashed(path)}`;
  const value = (token: DesignToken) => cssValue(token, name);
  const variant = contextsOf(source).some(({ name: modifier }) => modifier === 'theme')
    ? ['@custom-variant dark (&:where([data-theme="dark"], [data-theme="dark"] *));']
    : [];
  const left: string[] = [];
  const theme = ['@theme {', ...declarations(kept, '  ', value, noteOf, left), '}'].join('\n');
  const modes = modeRules(source, names, value, noteOf, left);
  const text = [
    ...[...clashes, ...new Set(left)].map(cssComment),
    ...variant,
    theme,
    ...modes,
  ].join('\n\n');
  return [{ path: 'theme.css', text: `${text}\n` }];
}
