import {
  type DesignToken,
  type FlatToken,
  flattenTokens,
  isReference,
  MODIFIER_CONTEXTS,
  referencePath,
  type Token,
  type TokenGroup,
  TokenGroupSchema,
  type TokenSource,
  type TokenType,
} from '@crewkite/contracts';
import {
  contextsOf,
  descriptionOf,
  type FormatFile,
  type FormatRead,
  FormatRefusal,
  type Found,
  type Layer,
  leftOutOf,
  oneLine,
  Reading,
  uniqueNames,
} from './model.ts';
import {
  cssComment,
  cssText,
  dashed,
  isWeightKeyword,
  type Parsed,
  readCssValue,
  WEIGHTS,
  writableCss,
} from './values.ts';

// CSS custom properties. `:root` holds the base and each mode context has its own selector:
// [data-theme="dark"], [data-contrast="high"], [data-density="compact"], [data-brand="acme"],
// and @media (prefers-reduced-motion: reduce) for reduced motion. A default context that sets
// values, or that the reader could not tell otherwise, also matches :root:not([data-theme]).
// A token's property is `--<group>-<path with dashes>`, the name usage counting reads, so nested
// groups come back as one dashed name. A reference is var() of the token it names.

/** Blocks nest at most this deep before a file is refused. */
const MAX_DEPTH = 64;

/**
 * One declaration. `hint` is a comment after it on the same line, which the writer uses to state
 * a weight's type and keyword, since CSS holds a weight as a plain number.
 */
export type CssDeclaration = {
  property: string;
  value: string;
  description?: string;
  hint?: string;
};
export type CssBlock = { prelude: string; atRules: string[]; declarations: CssDeclaration[] };

const stringEnd = (text: string, start: number) => {
  let index = start + 1;
  while (index < text.length && text[index] !== text[start] && text[index] !== '\n')
    index += text[index] === '\\' ? 2 : 1;
  return Math.min(index + 1, text.length);
};

/**
 * Every block of a stylesheet in the order it opens, empty ones included, with the at-rules
 * around it. A comment on the lines just before a declaration is its description. A comment after
 * a declaration on the same line belongs to that declaration and describes nothing.
 */
export function cssBlocks(text: string): CssBlock[] {
  const blocks: CssBlock[] = [];
  const stack: CssBlock[] = [];
  let buffer = '';
  // Whether the buffer holds only whitespace. Checking it by trimming would rescan the buffer at
  // every comment.
  let blank = true;
  let comment: string | undefined;
  let trailing = false;
  let last: CssDeclaration | undefined;
  let depth = 0;
  let line = 1;
  for (let index = 0; index < text.length; index++) {
    const char = text[index] as string;
    if (char === '/' && text[index + 1] === '*') {
      const close = text.indexOf('*/', index + 2);
      if (close < 0) throw new FormatRefusal(`The comment on line ${line} never closes.`);
      const body = text.slice(index + 2, close);
      if (depth === 0 && blank) {
        if (!trailing) comment = body;
        else if (last) last.hint = body.trim();
      }
      line += body.split('\n').length - 1;
      index = close + 1;
      continue;
    }
    if (char === '"' || char === "'") {
      const end = stringEnd(text, index);
      buffer += text.slice(index, end);
      blank = false;
      index = end - 1;
      continue;
    }
    if (char === '\n') {
      line++;
      trailing = false;
      last = undefined;
    }
    if (char === '(') depth++;
    else if (char === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0 && char === '{') {
      if (stack.length >= MAX_DEPTH)
        throw new FormatRefusal(`Rules nest more than ${MAX_DEPTH} levels deep.`);
      const block: CssBlock = {
        prelude: buffer.trim().replace(/\s+/g, ' '),
        atRules: stack.filter((open) => open.prelude.startsWith('@')).map((open) => open.prelude),
        declarations: [],
      };
      stack.push(block);
      blocks.push(block);
      buffer = '';
      blank = true;
      comment = undefined;
      trailing = false;
      last = undefined;
      continue;
    } else if (depth === 0 && (char === ';' || char === '}')) {
      const raw = buffer.trim();
      const colon = raw.indexOf(':');
      const open = stack.at(-1);
      last = undefined;
      if (open && colon > 0 && !raw.startsWith('@')) {
        const description = descriptionOf(comment);
        last = {
          property: raw.slice(0, colon).trim(),
          value: raw
            .slice(colon + 1)
            .replace(/!\s*important\s*$/i, '')
            .trim(),
          ...(description ? { description } : {}),
        };
        open.declarations.push(last);
      }
      buffer = '';
      blank = true;
      comment = undefined;
      trailing = char === ';';
      if (char === '}' && !stack.pop())
        throw new FormatRefusal(`Line ${line} closes a rule that never opened.`);
      continue;
    }
    buffer += char;
    if (blank && !/\s/.test(char)) blank = false;
  }
  const open = stack.at(-1);
  if (open)
    throw new FormatRefusal(`The rule ${oneLine(open.prelude || 'at the end', 80)} never closes.`);
  return blocks;
}

/** Where a block's values go: the base, one mode context, or nowhere, with the reason. */
export type Place =
  | { base: true }
  | { modifier: string; context: string; isDefault: boolean }
  | { reason: string };

const MEDIA: Record<string, [string, string]> = {
  '@media (prefers-reduced-motion: reduce)': ['motion', 'reduced'],
  '@media (prefers-color-scheme: dark)': ['theme', 'dark'],
  '@media (prefers-contrast: more)': ['contrast', 'high'],
};

/** What a block's selector and at-rules say about the mode its values belong to. */
export function placeOf(block: CssBlock): Place {
  const atRules = block.atRules
    .map((rule) => rule.replace(/\s*:\s*/g, ': ').replace(/\(\s+|\s+\)/g, (match) => match.trim()))
    .filter((rule) => !/^@layer\b/.test(rule));
  const selector = oneLine(block.prelude, 80);
  const parts = block.prelude.split(',').map((part) => part.replace(/\s+/g, ''));
  const root = (part: string) => part === ':root' || part === 'html';
  if (atRules.length > 1) return { reason: `is inside ${oneLine(atRules.join(' and '), 120)}.` };
  const media = atRules[0];
  if (media !== undefined) {
    const mode = MEDIA[media];
    if (!mode || parts.length !== 1 || !root(parts[0] as string))
      return { reason: `is inside ${oneLine(media, 80)}, which names no mode CrewKite reads.` };
    return { modifier: mode[0], context: mode[1], isDefault: false };
  }
  if (parts.length === 1 && root(parts[0] as string)) return { base: true };
  const refused = {
    reason: `is in ${selector}, which is not :root or a mode selector CrewKite reads.`,
  };
  let marker: string | undefined;
  let mode: [string, string] | undefined;
  for (const part of parts) {
    const not = /^(?::root|html)?:not\(\[data-([a-z]+)\]\)$/.exec(part);
    const attribute = /^(?::root|html)?\[data-([a-z]+)=(["']?)([A-Za-z0-9_-]+)\2\]$/.exec(part);
    const dark = /^(?::root|html)?\.dark$/.test(part);
    if (not && marker === undefined) marker = not[1];
    else if (attribute && !mode) mode = [attribute[1] as string, attribute[3] as string];
    else if (dark && !mode) mode = ['theme', 'dark'];
    else return refused;
  }
  if (!mode || (marker !== undefined && marker !== mode[0])) return refused;
  return { modifier: mode[0], context: mode[1], isDefault: marker === mode[0] };
}

const isBase = (block: CssBlock) => 'base' in placeOf(block);

/**
 * The base and the mode layers of a stylesheet, for a reader that names its own properties. Each
 * property `found` turns into a value, or into undefined when the reader takes no notice of it. A
 * property set twice for one place keeps its last value, as the cascade does.
 */
export function readBlocks(
  blocks: readonly CssBlock[],
  reading: Reading,
  found: (declaration: CssDeclaration) => Found | undefined,
  base: (block: CssBlock) => boolean = isBase,
): { base: Found[]; layers: Layer[]; defaults: Record<string, string> } {
  const kept = new Map<string, Map<string, Found>>();
  const layers = new Map<string, Layer>();
  const defaults: Record<string, string> = {};
  for (const block of blocks) {
    const place: Place = base(block) ? { base: true } : placeOf(block);
    if ('reason' in place) {
      for (const declaration of block.declarations)
        if (declaration.property.startsWith('--')) reading.skip(declaration.property, place.reason);
      continue;
    }
    const key = 'base' in place ? '' : `${place.modifier}\n${place.context}`;
    if (!('base' in place)) {
      if (!layers.has(key))
        layers.set(key, {
          modifier: place.modifier,
          context: place.context,
          at: `${place.modifier} ${place.context}`,
          found: [],
        });
      if (place.isDefault) defaults[place.modifier] = place.context;
    }
    const values = kept.get(key) ?? new Map<string, Found>();
    kept.set(key, values);
    for (const declaration of block.declarations) {
      const value = found(declaration);
      if (!value) continue;
      values.delete(value.key);
      values.set(value.key, value);
    }
  }
  for (const [key, values] of kept)
    if (key) (layers.get(key) as Layer).found.push(...values.values());
  return { base: [...(kept.get('')?.values() ?? [])], layers: [...layers.values()], defaults };
}

const PREFIX = new RegExp(`^--(${TokenGroupSchema.options.join('|')})-(.+)$`);
const GROUP_NAMES =
  'Start it with --color-, --type-, --spacing-, --radius-, --shadow- or --motion-.';

/** The hint the writer leaves after a weight: its type, and the W3C keyword it stands for. */
const WEIGHT_HINT = /^fontWeight(?: ([a-z-]+))?$/;

/** CSS text as a token, with the hint the writer left after it on the same line. */
export function readHinted(
  group: TokenGroup,
  name: string,
  text: string,
  hint: string | undefined,
  type?: TokenType,
): Parsed {
  const weight = group === 'type' ? WEIGHT_HINT.exec(hint ?? '') : null;
  const parsed = readCssValue(group, name, text, weight ? 'fontWeight' : type);
  const keyword = weight?.[1];
  return 'token' in parsed &&
    keyword &&
    parsed.token.$type === 'fontWeight' &&
    Object.hasOwn(WEIGHTS, keyword) &&
    WEIGHTS[keyword] === parsed.token.$value
    ? { ...parsed, token: { ...parsed.token, $value: keyword } as Token }
    : parsed;
}

/** A declaration's value as a found value: a var() reference by name, or the parsed text. */
export function cssFound(
  declaration: CssDeclaration,
  group: TokenGroup,
  name: string,
  reading: Reading,
  type?: TokenType,
): Found {
  const key = declaration.property.slice(2);
  const description = declaration.description ? { $description: declaration.description } : {};
  const alias = /^var\(\s*--([A-Za-z0-9_-]+)\s*\)$/.exec(declaration.value)?.[1];
  const base = { key, at: declaration.property, group, names: [name] };
  if (alias)
    return { ...base, value: { ref: alias, ...(type ? { $type: type } : {}), ...description } };
  const parsed = readHinted(group, name, declaration.value, declaration.hint, type);
  if ('token' in parsed && parsed.repaired) reading.repair(declaration.property, parsed.repaired);
  return {
    ...base,
    value: 'token' in parsed ? { token: parsed.token, ...description } : parsed,
  };
}

export function readCss(files: readonly FormatFile[]): FormatRead {
  const reading = new Reading();
  const blocks = files.flatMap((file) => cssBlocks(file.text));
  if (!blocks.some(isBase))
    throw new FormatRefusal('The file has no :root rule, so it holds no base tokens.');
  const { base, layers, defaults } = readBlocks(blocks, reading, (declaration) => {
    if (!declaration.property.startsWith('--')) return undefined;
    const match = PREFIX.exec(declaration.property);
    if (!match)
      return {
        key: declaration.property.slice(2),
        at: declaration.property,
        names: [],
        value: { reason: `names no group. ${GROUP_NAMES}` },
      };
    return cssFound(declaration, match[1] as TokenGroup, match[2] as string, reading);
  });
  return reading.build(base, layers, defaults);
}

// Writing.

/** A token's value as CSS, or undefined for a color CSS cannot hold. */
export type CssValue = (token: DesignToken) => string | undefined;

/** A token's value as CSS: var() for a reference, its text otherwise. */
export function cssValue(
  token: DesignToken,
  name: (path: string) => string = cssName,
): string | undefined {
  return isReference(token.$value)
    ? `var(${name(referencePath(token.$value as string))})`
    : writableCss(token as Token);
}

/** The custom property for a token path. */
export const cssName = (path: string) => `--${dashed(path)}`;

/**
 * What a weight's number cannot say, for a comment after it: that it is a weight, when its name
 * does not say so, and the keyword it was written as.
 */
export function weightNote(path: string, token: DesignToken): string | undefined {
  if (token.$type !== 'fontWeight' || isReference(token.$value)) return undefined;
  const keyword = isWeightKeyword(token as Token) ? ` ${String(token.$value)}` : '';
  return keyword || !/weight/i.test(path) ? `fontWeight${keyword}` : undefined;
}

const hint = (note: string | undefined) => (note ? ` ${cssComment(note)}` : '');

/** Why a token is left out of a file, for the comments at its top. */
export const leftOut = (path: string, token: DesignToken) =>
  `${path} is left out: ${cssText(token as Token)} is not a color CrewKite reads.`;

/** The note for a value a stylesheet cannot hold, for `leftOutOf`. */
export const cssRefused = ({ token }: FlatToken, name: string) =>
  writableCss(token as Token) === undefined ? leftOut(name, token) : undefined;

/** The note for a token a file leaves out, from `leftOutOf`, or undefined for one it holds. */
export type NoteOf = (item: FlatToken, mode?: string) => string | undefined;

/**
 * Declarations at an indent, each description on the line above as a comment. A token the file
 * leaves out is not declared, and `left` gets its note for the top of the file. `mode` names the
 * context a mode's rule sets.
 */
export function declarations(
  tokens: readonly (FlatToken & { name: string })[],
  indent: string,
  value: CssValue,
  noteOf: NoteOf,
  left: string[],
  mode?: string,
): string[] {
  return tokens.flatMap((item) => {
    const { name, path, token } = item;
    const note = noteOf(item, mode);
    const text = note ? undefined : value(token);
    if (text === undefined) {
      left.push(note ?? leftOut(path, token));
      return [];
    }
    return [
      ...(token.$description ? [`${indent}${cssComment(token.$description)}`] : []),
      `${indent}${name}: ${text};${hint(weightNote(path, token))}`,
    ];
  });
}

/**
 * The rules after :root for each mode context, in the order brand, theme, contrast, density,
 * motion, so a later modifier wins as the resolver says. A context with nothing to set and a
 * default the reader can tell for itself write nothing.
 */
export function modeRules(
  source: TokenSource,
  names: Map<string, string>,
  value: CssValue,
  noteOf: NoteOf,
  left: string[],
): string[] {
  const out: string[] = [];
  for (const { name, context, isDefault, overrides } of contextsOf(source)) {
    const first = name === 'brand' ? undefined : MODIFIER_CONTEXTS[name][0];
    const marked = isDefault && (overrides.length > 0 || name === 'brand' || context !== first);
    if (!marked && overrides.length === 0 && name !== 'brand') continue;
    const written = overrides.flatMap((flat) => {
      const property = names.get(flat.path);
      return property ? [{ ...flat, name: property }] : [];
    });
    const media = name === 'motion' && context === 'reduced' && !marked;
    const selector = media
      ? ':root'
      : [marked ? `:root:not([data-${name}])` : '', `[data-${name}="${context}"]`]
          .filter(Boolean)
          .join(',\n');
    const body = [
      `${selector} {`,
      ...declarations(written, '  ', value, noteOf, left, `${name} ${context}`),
      '}',
    ];
    out.push(
      media
        ? [
            '@media (prefers-reduced-motion: reduce) {',
            ...body.map((line) => `  ${line}`),
            '}',
          ].join('\n')
        : body.join('\n'),
    );
  }
  return out;
}

export function writeCss(source: TokenSource): FormatFile[] {
  const { kept, clashes } = uniqueNames(flattenTokens(source.tokens), cssName);
  const { held, noteOf } = leftOutOf(kept, cssRefused);
  const names = new Map(held.map((flat) => [flat.path, flat.name]));
  const value = (token: DesignToken) => cssValue(token);
  const left: string[] = [];
  const root = [':root {', ...declarations(kept, '  ', value, noteOf, left), '}'].join('\n');
  const modes = modeRules(source, names, value, noteOf, left);
  const text = [...[...clashes, ...new Set(left)].map(cssComment), root, ...modes].join('\n\n');
  return [{ path: 'tokens.css', text: `${text}\n` }];
}
