import { posix } from 'node:path';
import {
  type DesignToken,
  type DesignTokens,
  isReference,
  isTokenNode,
  MAX_BRANDS,
  type Token,
  type TokenSource,
  type TokenTree,
} from '@crewkite/contracts';
import { dimension, duration, jsonIndex, lineAt } from '../import.ts';
import {
  contextsOf,
  descriptionOf,
  type FormatFile,
  type FormatRead,
  FormatRefusal,
  type Found,
  isObject,
  isReferenceText,
  jsonText,
  type Layer,
  Reading,
  type Value,
} from './model.ts';
import {
  type ColorSpace,
  cssColor,
  hexOf,
  MAX_VALUE_LENGTH,
  parseColor,
  shadowLayers,
  srgbOf,
  TOO_LONG,
} from './values.ts';

// The W3C design tokens format, 2025.10, and its Resolver module for modes. The base is one token
// file. Each context that sets values has its own file, and the resolver names them all, with
// the modifiers in the order brand, theme, contrast, density, motion. Colors are written as the
// format's color objects. The JSON readers of the other formats share the walk and the values.

/** A file as JSON, or a refusal that names the line where it stops parsing. */
export function parseJson(file: FormatFile): unknown {
  const text = file.text.replace(/^﻿/, '');
  try {
    return JSON.parse(text);
  } catch {
    throw new FormatRefusal(
      `${file.path}: line ${lineAt(text, jsonIndex(text))} is not valid JSON.`,
    );
  }
}

/** A JSON object, or a refusal that says what the file must hold. */
export function jsonObject(file: FormatFile, what: string): Record<string, unknown> {
  const value = parseJson(file);
  if (!isObject(value)) throw new FormatRefusal(`${file.path} is not ${what}.`);
  return value;
}

export type JsonToken = { names: string[]; type: unknown; node: Record<string, unknown> };

// A token tree in a real file nests a few levels. Past these a file is cut short, with a note.
const MAX_JSON_DEPTH = 16;
const MAX_JSON_TOKENS = 5000;

/**
 * The tokens of a JSON tree in file order. A node with `$value`, or `value` in the classic form,
 * is a token. `$type` on a group carries down to the tokens below it.
 */
export function jsonTokens(
  root: unknown,
  reading: Reading,
  options: { at: string; classic?: boolean },
): JsonToken[] {
  const out: JsonToken[] = [];
  const walk = (node: Record<string, unknown>, names: string[], inherited: unknown) => {
    for (const [key, child] of Object.entries(node)) {
      if (key.startsWith('$')) continue;
      const at = [...names, key];
      if (!isObject(child)) {
        reading.skip(`${options.at}: ${at.join('.')}`, 'is neither a token nor a group.');
        continue;
      }
      const token = '$value' in child || (options.classic === true && 'value' in child);
      if (token && out.length >= MAX_JSON_TOKENS) {
        reading.skip(
          options.at,
          `holds more than ${MAX_JSON_TOKENS} tokens. The rest are not read.`,
        );
        return;
      }
      const type = child.$type ?? (options.classic ? child.type : undefined) ?? inherited;
      if (token) out.push({ names: at, type, node: child });
      else if (at.length >= MAX_JSON_DEPTH)
        reading.skip(
          `${options.at}: ${at.join('.')}`,
          `nests more than ${MAX_JSON_DEPTH} levels deep.`,
        );
      else walk(child, at, child.$type ?? inherited);
    }
  };
  if (isObject(root)) walk(root, [], undefined);
  return out;
}

const SPACES = new Set<string>([
  'srgb',
  'srgb-linear',
  'display-p3',
  'hsl',
  'hwb',
  'lab',
  'lch',
  'oklab',
  'oklch',
  'xyz-d65',
  'xyz-d50',
]);

/** A W3C color object as CSS text: hex for sRGB with a hex, else from its components. */
export function colorFromObject(value: unknown): string | undefined {
  if (!isObject(value)) return undefined;
  const alpha = typeof value.alpha === 'number' ? Math.min(1, Math.max(0, value.alpha)) : 1;
  if (value.colorSpace === 'srgb' && typeof value.hex === 'string') {
    const hex = parseColor(value.hex);
    if (hex && /^#[0-9a-f]{6}$/i.test(value.hex)) return hexOf(hex.components, alpha);
  }
  const components = value.components;
  if (
    typeof value.colorSpace !== 'string' ||
    !SPACES.has(value.colorSpace) ||
    !Array.isArray(components) ||
    components.length !== 3 ||
    !components.every((part) => typeof part === 'number' && Number.isFinite(part))
  )
    return undefined;
  return cssColor({
    colorSpace: value.colorSpace as ColorSpace,
    components: components as [number, number, number],
    alpha,
  });
}

/** CSS color text as a W3C color object, or the text itself when it is not a color CrewKite reads. */
export function colorObject(text: string, srgbOnly = false): unknown {
  const color = parseColor(text);
  if (!color) return text;
  const rgb = srgbOf(color);
  const round = (value: number) => Number(value.toFixed(4));
  const own = !srgbOnly && color.colorSpace !== 'srgb';
  return {
    colorSpace: own ? color.colorSpace : 'srgb',
    components: own ? color.components : rgb.map(round),
    alpha: round(color.alpha),
    hex: hexOf(rgb),
  };
}

function color(value: unknown): string | undefined {
  if (typeof value === 'string') return parseColor(value) ? value.trim() : undefined;
  return colorFromObject(value);
}

function measure(value: unknown, units: readonly string[]) {
  if (typeof value === 'string') {
    const found = units.includes('px') ? dimension(value) : duration(value);
    return found && units.includes(found.unit) ? found : undefined;
  }
  if (isObject(value) && typeof value.value === 'number' && units.includes(value.unit as string))
    return { value: value.value, unit: value.unit as string };
  return undefined;
}

function shadow(value: unknown): Value {
  const layers: unknown[] = [];
  for (const item of Array.isArray(value) ? value : [value]) {
    if (!isObject(item)) return { reason: 'is not a shadow: each layer is an object.' };
    if (isReferenceText(item.color))
      return { reason: 'refers to a color inside a shadow, which CrewKite does not hold yet.' };
    const sizes = [item.offsetX, item.offsetY, item.blur, item.spread ?? '0px'].map((size) =>
      measure(size, ['px', 'rem']),
    );
    const found = color(item.color);
    if (!found || sizes.some((size) => !size))
      return { reason: 'is not a shadow of a color, offsets, blur and spread in px or rem.' };
    const [offsetX, offsetY, blur, spread] = sizes;
    layers.push({
      color: found,
      offsetX,
      offsetY,
      blur,
      spread,
      ...(item.inset === true ? { inset: true } : {}),
    });
  }
  if (layers.length === 0) return { reason: 'is a shadow with no layer.' };
  return { token: { $type: 'shadow', $value: Array.isArray(value) ? layers : layers[0] } as Token };
}

const TYPES = new Set([
  'color',
  'dimension',
  'duration',
  'fontFamily',
  'fontWeight',
  'cubicBezier',
  'number',
  'shadow',
]);

/**
 * A W3C value of `type` as a found value. A string in braces is a reference. A color may be an
 * object or CSS text, and a size or duration an object or text such as `16px`.
 */
export function decodeValue(type: unknown, value: unknown): Value {
  const stated = typeof type === 'string' && TYPES.has(type) ? (type as Token['$type']) : undefined;
  if (typeof value === 'string' && value.length > MAX_VALUE_LENGTH) return { reason: TOO_LONG };
  if (isReferenceText(value))
    return { ref: value.trim().slice(1, -1), ...(stated ? { $type: stated } : {}) };
  if (isObject(value) && '$ref' in value)
    return { reason: 'refers with $ref, which CrewKite does not read. Write {group.token}.' };
  if (type === undefined) return { reason: 'has no $type.' };
  if (!stated) return { reason: `is a ${String(type)} token, which CrewKite does not hold.` };
  switch (stated) {
    case 'color': {
      const found = color(value);
      return found
        ? { token: { $type: 'color', $value: found } }
        : { reason: 'is not a color CrewKite can read.' };
    }
    case 'dimension': {
      const found = measure(value, ['px', 'rem']);
      return found
        ? { token: { $type: 'dimension', $value: found } as Token }
        : { reason: 'is not a size in px or rem.' };
    }
    case 'duration': {
      const found = measure(value, ['ms', 's']);
      return found
        ? { token: { $type: 'duration', $value: found } as Token }
        : { reason: 'is not a duration in ms or s.' };
    }
    case 'shadow':
      return shadow(value);
    case 'fontWeight':
      return {
        token: {
          $type: 'fontWeight',
          $value: typeof value === 'string' ? value.toLowerCase() : value,
        } as Token,
      };
    default:
      // The contract checks the shape and names what is wrong.
      return { token: { $type: stated, $value: value } as Token };
  }
}

/** A JSON token as a found value, keyed by its path the way a reference names it. */
export function jsonFound(
  entry: JsonToken,
  at: string,
  value: Value,
  description?: unknown,
): Found {
  const key = entry.names.join('.');
  const text = descriptionOf(description ?? entry.node.$description);
  return {
    key,
    at: `${at}: ${key}`,
    names: entry.names,
    value: text && !('reason' in value) ? { ...value, $description: text } : value,
  };
}

// Writing.

/** A token's value as the W3C format writes it. */
export function encodeValue(token: DesignToken, srgbOnly = false): unknown {
  if (isReference(token.$value)) return token.$value;
  if (token.$type === 'color') return colorObject(token.$value as string, srgbOnly);
  if (token.$type === 'shadow')
    return Array.isArray(token.$value)
      ? shadowLayers(token as Extract<Token, { $type: 'shadow' }>).map((layer) => ({
          ...layer,
          color: colorObject(layer.color, srgbOnly),
        }))
      : {
          ...(token.$value as object),
          color: colorObject((token.$value as { color: string }).color, srgbOnly),
        };
  return token.$value;
}

/** A token tree as JSON, each token through `write`. Empty groups are left out. */
export function treeJson(
  tokens: Partial<DesignTokens>,
  write: (token: DesignToken) => Record<string, unknown>,
): Record<string, unknown> {
  const walk = (node: TokenTree<DesignToken>): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(node).map(([name, child]) => [
        name,
        isTokenNode(child) ? write(child) : walk(child),
      ]),
    );
  return Object.fromEntries(
    Object.entries(tokens)
      .filter(([, tree]) => tree && Object.keys(tree).length > 0)
      .map(([group, tree]) => [group, walk(tree as TokenTree<DesignToken>)]),
  );
}

const w3cToken = (token: DesignToken) => ({
  $type: token.$type,
  $value: encodeValue(token),
  ...(token.$description ? { $description: token.$description } : {}),
});

const BASE = 'design.tokens.json';
const RESOLVER = 'design.resolver.json';

export function writeW3c(source: TokenSource): FormatFile[] {
  const files: FormatFile[] = [{ path: BASE, text: jsonText(treeJson(source.tokens, w3cToken)) }];
  const contexts = contextsOf(source);
  if (contexts.length === 0) return files;
  const modifiers: Record<string, { contexts: Record<string, unknown[]>; default: string }> = {};
  for (const { name, context, overrides } of contexts) {
    const modifier = modifiers[name] ?? {
      contexts: {},
      default: source.modifiers?.[name]?.default as string,
    };
    modifiers[name] = modifier;
    if (overrides.length === 0) {
      modifier.contexts[context] = [];
      continue;
    }
    const path = `${name}-${context}.tokens.json`;
    modifier.contexts[context] = [{ $ref: path }];
    files.push({
      path,
      text: jsonText(treeJson(source.modifiers?.[name]?.contexts[context] ?? {}, w3cToken)),
    });
  }
  const resolver = {
    version: '2025.10',
    sets: { base: { sources: [{ $ref: BASE }] } },
    modifiers,
    resolutionOrder: [
      { $ref: '#/sets/base' },
      ...Object.keys(modifiers).map((name) => ({ $ref: `#/modifiers/${name}` })),
    ],
  };
  files.push({ path: RESOLVER, text: jsonText(resolver) });
  return files;
}

// Reading.

const isResolver = (value: unknown) => isObject(value) && 'resolutionOrder' in value;

/** A path a resolver names, from the resolver's own folder. */
const beside = (from: string, ref: string) => posix.normalize(posix.join(posix.dirname(from), ref));

function besides(from: string, ref: string): string {
  const path = beside(from, ref);
  if (path.startsWith('../'))
    throw new FormatRefusal(`${from} refers to ${ref}, which is outside the project.`);
  return path;
}

function fileRefs(resolver: Record<string, unknown>): string[] {
  const refs: string[] = [];
  const sources = (list: unknown) => {
    if (Array.isArray(list))
      for (const source of list)
        if (isObject(source) && typeof source.$ref === 'string' && !source.$ref.startsWith('#'))
          refs.push(source.$ref);
  };
  const holder = (item: unknown) => {
    if (!isObject(item)) return;
    sources(item.sources);
    if (isObject(item.contexts)) for (const list of Object.values(item.contexts)) sources(list);
  };
  for (const group of [resolver.sets, resolver.modifiers])
    if (isObject(group)) for (const item of Object.values(group)) holder(item);
  if (Array.isArray(resolver.resolutionOrder))
    for (const item of resolver.resolutionOrder) holder(item);
  return refs;
}

/**
 * The files a resolver names that the import has not read yet. A path outside the project comes
 * back as written, so the import refuses it by name before it reads anything.
 */
export function w3cNeeds(files: readonly FormatFile[]): string[] {
  const have = new Set(files.map((file) => file.path));
  const out = new Set<string>();
  for (const file of files) {
    let value: unknown;
    try {
      value = JSON.parse(file.text.replace(/^﻿/, ''));
    } catch {
      continue;
    }
    if (isObject(value) && isResolver(value))
      for (const ref of fileRefs(value)) {
        const path = beside(file.path, ref);
        if (!have.has(path)) out.add(path);
      }
  }
  return [...out];
}

const ORDER = ['brand', 'theme', 'contrast', 'density', 'motion'];

/** The most entries a resolution order, or contexts a modifier, a read takes. */
const MAX_RESOLVER_ENTRIES = 64;

/**
 * The work one resolver may ask for, every set and context together: the sources it applies and
 * the tokens they hold. Each source can name a whole token file, so a small resolver could apply
 * one large file thousands of times. Twelve brands and every built-in mode, each context a full
 * file of 1,200 tokens, apply about 20 sources and 25,000 tokens.
 */
const MAX_APPLIED_SOURCES = 256;
const MAX_APPLIED_TOKENS = 65_536;

/** The first entries of a list, with a note when there are more. */
function bounded<T>(list: readonly T[], at: string, what: string, reading: Reading): readonly T[] {
  if (list.length > MAX_RESOLVER_ENTRIES)
    reading.skip(at, `holds ${list.length} ${what}. The first ${MAX_RESOLVER_ENTRIES} are read.`);
  return list.slice(0, MAX_RESOLVER_ENTRIES);
}

export function readW3c(files: readonly FormatFile[]): FormatRead {
  const reading = new Reading();
  const parsed = new Map(files.map((file) => [file.path, parseJson(file)]));
  const resolverPath = [...parsed].find(([, value]) => isResolver(value))?.[0];
  const walk = (path: string, root: unknown): Found[] => {
    if (!isObject(root))
      throw new FormatRefusal(`${path} is not a token file: it holds no object.`);
    return jsonTokens(root, reading, { at: path }).map((entry) =>
      jsonFound(entry, path, decodeValue(entry.type, entry.node.$value)),
    );
  };
  // A resolver may name one file from many places. Each file is read once.
  const decoded = new Map<string, Found[]>();
  const tokensOf = (path: string, root: unknown): Found[] => {
    const known = decoded.get(path);
    if (known) return known;
    const found = walk(path, root);
    decoded.set(path, found);
    return found;
  };
  // A later source sets a value again, and the later one wins, as the resolver says.
  const merged = (lists: Found[][]) => {
    const out = new Map<string, Found>();
    for (const found of lists.flat()) {
      out.delete(found.key);
      out.set(found.key, found);
    }
    return [...out.values()];
  };
  if (!resolverPath)
    return reading.build(merged([...parsed].map(([path, root]) => tokensOf(path, root))));

  const resolver = parsed.get(resolverPath) as Record<string, unknown>;
  if (!Array.isArray(resolver.resolutionOrder))
    throw new FormatRefusal(`${resolverPath}: resolutionOrder is not a list.`);
  const used = new Set([resolverPath]);
  const spent = { sources: 0, tokens: 0 };
  // A resolver past the budget is refused whole. Reading part of it would give a system it never
  // described.
  const apply = (found: Found[]) => {
    spent.sources++;
    spent.tokens += found.length;
    if (spent.sources > MAX_APPLIED_SOURCES || spent.tokens > MAX_APPLIED_TOKENS)
      throw new FormatRefusal(
        `${resolverPath} applies more than ${MAX_APPLIED_SOURCES} sources or ${MAX_APPLIED_TOKENS.toLocaleString('en-US')} tokens across its sets and contexts, so it is not read.`,
      );
    return found;
  };
  const sources = (list: unknown, at: string): Found[] => {
    if (!Array.isArray(list))
      throw new FormatRefusal(`${resolverPath}: ${at} has no list of sources.`);
    // The file each source names, however its path is spelled, or undefined for inline tokens.
    const files = list.map((source) => {
      if (!isObject(source) || typeof source.$ref !== 'string') return undefined;
      if (source.$ref.includes('#'))
        throw new FormatRefusal(
          `${resolverPath}: ${at} refers to ${source.$ref}. A source names a whole token file.`,
        );
      return besides(resolverPath, source.$ref);
    });
    // A file named twice in one list counts where it last appears, since the later source wins.
    const last = new Map(files.map((path, index) => [path, index]));
    return merged(
      list.map((source, index) => {
        const path = files[index];
        if (path !== undefined && last.get(path) !== index) return [];
        if (path === undefined)
          return apply(tokensOf(`${resolverPath} ${at} source ${index + 1}`, source));
        if (!parsed.has(path))
          throw new FormatRefusal(
            `${resolverPath} refers to ${path}, which the import did not read.`,
          );
        used.add(path);
        return apply(tokensOf(path, parsed.get(path)));
      }),
    );
  };
  const lookup = (ref: string) => {
    const match = /^#\/(sets|modifiers)\/(.+)$/.exec(ref);
    const holder = match ? resolver[match[1] as string] : undefined;
    const item = isObject(holder) ? holder[match?.[2] as string] : undefined;
    if (!match || !isObject(item))
      throw new FormatRefusal(
        `${resolverPath}: resolutionOrder names ${ref}, which it does not hold.`,
      );
    return { kind: match[1] === 'sets' ? 'set' : 'modifier', name: match[2] as string, item };
  };

  const base: Found[][] = [];
  const layers: Layer[] = [];
  const defaults: Record<string, string> = {};
  const seen: string[] = [];
  const brands = new Set<string>();
  // A set or modifier named twice in the order counts where it last appears.
  const order = bounded(
    resolver.resolutionOrder as unknown[],
    'resolutionOrder',
    'entries',
    reading,
  );
  const final = new Map<string, number>();
  order.forEach((entry, index) => {
    if (isObject(entry) && typeof entry.$ref === 'string') final.set(entry.$ref, index);
  });
  for (const [index, entry] of order.entries()) {
    if (isObject(entry) && typeof entry.$ref === 'string' && final.get(entry.$ref) !== index)
      continue;
    const { kind, name, item } =
      isObject(entry) && typeof entry.$ref === 'string'
        ? lookup(entry.$ref)
        : isObject(entry) && typeof entry.name === 'string'
          ? { kind: entry.type, name: entry.name, item: entry }
          : { kind: undefined, name: '', item: {} };
    if (kind === 'set') {
      if (seen.length > 0)
        reading.repair(
          `set ${name}`,
          'A set after a modifier reads into the base, so the modifiers still apply over it.',
        );
      base.push(sources(item.sources, `set ${name}`));
    } else if (kind === 'modifier') {
      seen.push(name);
      if (!isObject(item.contexts))
        throw new FormatRefusal(`${resolverPath}: modifier ${name} has no contexts.`);
      if (typeof item.default === 'string') defaults[name] = item.default;
      for (const [context, list] of bounded(
        Object.entries(item.contexts),
        `modifier ${name}`,
        'contexts',
        reading,
      )) {
        // A brand past the limit is dropped later, so it is skipped before its sources are read.
        if (name === 'brand' && !brands.has(context)) {
          if (brands.size >= MAX_BRANDS) {
            reading.skip(`brand ${context}`, `A design system holds at most ${MAX_BRANDS} brands.`);
            continue;
          }
          brands.add(context);
        }
        layers.push({
          modifier: name,
          context,
          at: `${name} ${context}`,
          found: sources(list, `${name} ${context}`),
        });
      }
    } else
      throw new FormatRefusal(
        `${resolverPath}: resolutionOrder holds an entry that is not a set or a modifier.`,
      );
  }
  const known = seen.filter((name) => ORDER.includes(name));
  if (
    known.some(
      (name, index) => index > 0 && ORDER.indexOf(name) < ORDER.indexOf(known[index - 1] as string),
    )
  )
    reading.repair(
      'resolutionOrder',
      'CrewKite applies modes in the order brand, theme, contrast, density, motion.',
    );
  for (const path of parsed.keys())
    if (!used.has(path)) reading.skip(path, `is not named by ${resolverPath}, so it is not read.`);
  return reading.build(merged(base), layers, defaults);
}
