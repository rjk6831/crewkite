import { posix } from 'node:path';
import {
  type DesignToken,
  isReference,
  type Token,
  type TokenGroup,
  TokenGroupSchema,
  type TokenSource,
} from '@crewkite/contracts';
import { dimension, families } from '../import.ts';
import {
  defaultFirst,
  type FormatFile,
  type FormatRead,
  FormatRefusal,
  type Found,
  GROUPS,
  isObject,
  isReferenceText,
  jsonText,
  type Layer,
  Reading,
  stem,
  type Value,
} from './model.ts';
import {
  COMPUTED,
  familyText,
  MAX_VALUE_LENGTH,
  readCssValue,
  shadowLayers,
  sizeText,
  TOO_LONG,
  WEIGHTS,
} from './values.ts';
import { decodeValue, jsonFound, jsonObject, jsonTokens, parseJson, treeJson } from './w3c.ts';

// Tokens Studio JSON: token sets, `$themes` and `$metadata.tokenSetOrder`, tokens written with
// `value` and `type`. The writer puts the base in the set `base` and each context that sets values
// in a set of its own, such as `theme/dark`. A theme option is one context, and its group is the
// modifier. The first option of a group is the default. A set every option uses is the base.
// Reads both the single file and the folder of a multi-file sync, which starts at $metadata.json.
// A value that does math on references is refused, since the contract keeps no expressions.

type Studio = { type: Token['$type']; hint?: TokenGroup };
const STUDIO_TYPES: Record<string, Studio> = {
  color: { type: 'color', hint: 'color' },
  spacing: { type: 'dimension', hint: 'spacing' },
  sizing: { type: 'dimension' },
  dimension: { type: 'dimension' },
  borderRadius: { type: 'dimension', hint: 'radius' },
  fontSizes: { type: 'dimension', hint: 'type' },
  letterSpacing: { type: 'dimension', hint: 'type' },
  paragraphSpacing: { type: 'dimension', hint: 'type' },
  lineHeights: { type: 'number', hint: 'type' },
  fontFamilies: { type: 'fontFamily', hint: 'type' },
  fontFamily: { type: 'fontFamily', hint: 'type' },
  fontWeights: { type: 'fontWeight', hint: 'type' },
  fontWeight: { type: 'fontWeight', hint: 'type' },
  boxShadow: { type: 'shadow', hint: 'shadow' },
  shadow: { type: 'shadow', hint: 'shadow' },
  number: { type: 'number' },
  duration: { type: 'duration', hint: 'motion' },
  cubicBezier: { type: 'cubicBezier', hint: 'motion' },
};

/** A size Tokens Studio may write without a unit, which Figma reads as px. */
function size(value: unknown, at: string, reading: Reading) {
  if (typeof value === 'string' && value.length > MAX_VALUE_LENGTH) return undefined;
  if (
    typeof value === 'number' ||
    (typeof value === 'string' && /^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim()))
  ) {
    if (Number(value) !== 0) reading.repair(at, `${value} has no unit, so it reads as px.`);
    return { value: Number(value), unit: 'px' as const };
  }
  return typeof value === 'string' ? dimension(value) : undefined;
}

function decodeStudio(
  type: unknown,
  value: unknown,
  names: string[],
  at: string,
  reading: Reading,
): Value {
  if (typeof value === 'string' && value.length > MAX_VALUE_LENGTH) return { reason: TOO_LONG };
  if (isReferenceText(value)) {
    const studio = typeof type === 'string' ? STUDIO_TYPES[type] : undefined;
    return { ref: value.trim().slice(1, -1), ...(studio ? { $type: studio.type } : {}) };
  }
  if (typeof value === 'string' && /[{}]/.test(value)) return { reason: COMPUTED };
  const studio = typeof type === 'string' ? STUDIO_TYPES[type] : undefined;
  if (!studio) {
    const group = names[0] ?? '';
    if (
      (type === 'other' || type === undefined) &&
      GROUPS.has(group) &&
      typeof value !== 'object'
    ) {
      const parsed = readCssValue(group as TokenGroup, names.at(-1) ?? '', String(value));
      return 'token' in parsed ? { token: parsed.token } : parsed;
    }
    return type === undefined
      ? { reason: 'has no type.' }
      : { reason: `is a ${String(type)} token, which CrewKite does not hold.` };
  }
  switch (studio.type) {
    case 'dimension': {
      const found = size(value, at, reading);
      return found
        ? { token: { $type: 'dimension', $value: found } }
        : { reason: `is not a size in px or rem: ${String(value)}.` };
    }
    case 'number': {
      if (typeof value === 'string' && /%$/.test(value.trim())) {
        const number = Number(value.trim().slice(0, -1)) / 100;
        if (Number.isFinite(number)) {
          reading.repair(at, `${value} reads as the number ${number}.`);
          return { token: { $type: 'number', $value: number } };
        }
      }
      const found = typeof value === 'string' ? dimension(value) : undefined;
      if (found && !/^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(String(value).trim()))
        return { token: { $type: 'dimension', $value: found } };
      return { token: { $type: 'number', $value: Number(value) } };
    }
    case 'fontFamily':
      return {
        token: {
          $type: 'fontFamily',
          $value: typeof value === 'string' ? families(value) : value,
        } as Token,
      };
    case 'fontWeight': {
      if (typeof value === 'number' || /^\d+$/.test(String(value).trim()))
        return { token: { $type: 'fontWeight', $value: Number(value) } };
      const keyword = String(value).trim().toLowerCase().replace(/\s+/g, '-');
      return Object.hasOwn(WEIGHTS, keyword)
        ? { token: { $type: 'fontWeight', $value: keyword } as Token }
        : { reason: `is not a font weight CrewKite can read: ${String(value)}.` };
    }
    case 'shadow': {
      const layers: unknown[] = [];
      for (const layer of Array.isArray(value) ? value : [value]) {
        if (!isObject(layer)) return { reason: 'is not a shadow: each layer is an object.' };
        const sizes = [layer.x, layer.y, layer.blur, layer.spread ?? 0].map((part) =>
          size(part, at, reading),
        );
        if (sizes.some((part) => !part) || typeof layer.color !== 'string')
          return { reason: 'is not a shadow of x, y, blur, spread and a color.' };
        if (/[{}]/.test(layer.color))
          return { reason: 'refers to a color inside a shadow, which CrewKite does not hold yet.' };
        const [offsetX, offsetY, blur, spread] = sizes;
        layers.push({
          color: layer.color.trim(),
          offsetX,
          offsetY,
          blur,
          spread,
          ...(layer.type === 'innerShadow' ? { inset: true } : {}),
        });
      }
      return {
        token: { $type: 'shadow', $value: Array.isArray(value) ? layers : layers[0] } as Token,
      };
    }
    default:
      return decodeValue(studio.type, value);
  }
}

const DESCRIPTION = (node: Record<string, unknown>) => node.description ?? node.$description;

function setTokens(name: string, tree: unknown, reading: Reading): Found[] {
  return jsonTokens(tree, reading, { at: name, classic: true }).map((entry) => {
    const value = entry.node.$value ?? entry.node.value;
    const at = `${name}: ${entry.names.join('.')}`;
    const studio = typeof entry.type === 'string' ? STUDIO_TYPES[entry.type] : undefined;
    return {
      ...jsonFound(
        entry,
        name,
        decodeStudio(entry.type, value, entry.names, at, reading),
        DESCRIPTION(entry.node),
      ),
      ...(studio?.hint ? { hint: studio.hint } : {}),
    };
  });
}

/** The files a multi-file sync names in $metadata.json and the import has not read yet. */
export function studioNeeds(files: readonly FormatFile[]): string[] {
  const metadata = files.find((file) => stem(file.path) === '$metadata.json');
  if (!metadata) return [];
  let value: unknown;
  try {
    value = JSON.parse(metadata.text.replace(/^﻿/, ''));
  } catch {
    return [];
  }
  const folder = posix.dirname(metadata.path);
  const order = isObject(value) && Array.isArray(value.tokenSetOrder) ? value.tokenSetOrder : [];
  const have = new Set(files.map((file) => file.path));
  return ['$themes', ...order.filter((set): set is string => typeof set === 'string')]
    .map((set) => posix.normalize(posix.join(folder, `${set}.json`)))
    .filter((path) => !have.has(path) && !path.startsWith('../'));
}

/** The most theme options a read takes. Five modifiers hold no more contexts than this. */
const MAX_THEME_OPTIONS = 64;

/** A theme option's name as a context: `High contrast` in the group contrast is `high`. */
function contextName(name: string, group: string) {
  const words = name
    .trim()
    .split(/[\s_-]+/)
    .filter((word) => word && word.toLowerCase() !== group);
  return group === 'brand' ? words.join('-') : words.join('-').toLowerCase();
}

export function readStudio(files: readonly FormatFile[]): FormatRead {
  const reading = new Reading();
  const sets = new Map<string, unknown>();
  let themes: unknown;
  let order: unknown;
  let folder: string | undefined;
  const metadata = files.find((file) => stem(file.path) === '$metadata.json');
  if (metadata) {
    folder = posix.dirname(metadata.path);
    order = jsonObject(metadata, 'Tokens Studio metadata').tokenSetOrder;
    for (const file of files) {
      if (file === metadata) continue;
      if (stem(file.path) === '$themes.json') themes = parseJson(file);
      else sets.set(posix.relative(folder, file.path).replace(/\.json$/, ''), parseJson(file));
    }
  } else {
    const [file, ...rest] = files;
    if (!file) throw new FormatRefusal('No file was given.');
    for (const other of rest)
      reading.skip(other.path, 'is not read. A Tokens Studio folder starts at $metadata.json.');
    const root = jsonObject(file, 'a Tokens Studio file: it holds no object');
    themes = root.$themes;
    order = isObject(root.$metadata) ? root.$metadata.tokenSetOrder : undefined;
    for (const [key, value] of Object.entries(root))
      if (!key.startsWith('$')) {
        if (isObject(value)) sets.set(key, value);
        else reading.skip(key, 'is not a token set.');
      }
  }
  if (themes !== undefined && !Array.isArray(themes))
    throw new FormatRefusal('$themes is not a list of theme options.');
  const listed = Array.isArray(order) ? order.filter((set) => typeof set === 'string') : [];
  for (const set of new Set(listed))
    if (!sets.has(set))
      reading.skip(
        `$metadata: ${set}`,
        folder !== undefined && posix.normalize(posix.join(folder, set)).startsWith('../')
          ? 'is outside the project, so it is not read.'
          : 'is in tokenSetOrder, and no set has that name.',
      );
  const named = listed.filter((set) => sets.has(set));
  const ordered = [...new Set([...named, ...sets.keys()])];

  const options: { group: string; context: string; at: string; uses: Set<string> }[] = [];
  const all = (themes as unknown[] | undefined) ?? [];
  if (all.length > MAX_THEME_OPTIONS)
    reading.skip(
      '$themes',
      `holds ${all.length} options. The first ${MAX_THEME_OPTIONS} are read.`,
    );
  for (const option of all.slice(0, MAX_THEME_OPTIONS)) {
    if (
      !isObject(option) ||
      typeof option.name !== 'string' ||
      !isObject(option.selectedTokenSets)
    ) {
      reading.skip('$themes', 'holds an option without a name or token sets, so it is not read.');
      continue;
    }
    if (typeof option.group !== 'string') {
      reading.skip(
        `$themes: ${option.name}`,
        'has no group. A group names the mode, such as theme.',
      );
      continue;
    }
    const group = option.group.trim().toLowerCase();
    options.push({
      group,
      context: contextName(option.name, group),
      at: `$themes: ${option.group}/${option.name}`,
      uses: new Set(
        Object.entries(option.selectedTokenSets)
          .filter(([, state]) => state === 'enabled' || state === 'source')
          .map(([set]) => set),
      ),
    });
  }

  // Options share sets, and each set is read once.
  const read = new Map<string, Found[]>();
  const tokensOf = (name: string) => {
    const known = read.get(name);
    if (known) return known;
    const found = setTokens(name, sets.get(name), reading);
    read.set(name, found);
    return found;
  };
  // A later set sets a value again, and the later one wins, as Tokens Studio applies them.
  const merged = (names: readonly string[]) => {
    const out = new Map<string, Found>();
    for (const name of names)
      for (const found of tokensOf(name)) {
        out.delete(found.key);
        out.set(found.key, found);
      }
    return [...out.values()];
  };
  const base: string[] = [];
  const own = new Map<(typeof options)[number], string[]>(options.map((option) => [option, []]));
  for (const set of ordered) {
    const users = options.filter((option) => option.uses.has(set));
    if (users.length === 0 || users.length === options.length) base.push(set);
    else if (new Set(users.map((option) => option.group)).size > 1)
      reading.skip(
        set,
        'is used by options of more than one group, which no single mode can hold.',
      );
    else for (const option of users) own.get(option)?.push(set);
  }
  const layers: Layer[] = options.map((option) => ({
    modifier: option.group,
    context: option.context,
    at: option.at,
    found: merged(own.get(option) ?? []),
  }));
  const defaults: Record<string, string> = {};
  for (const option of options) defaults[option.group] ??= option.context;
  return reading.build(merged(base), layers, defaults);
}

// Writing.

const TYPES: Record<string, string> = {
  'color.color': 'color',
  'type.dimension': 'fontSizes',
  'type.number': 'lineHeights',
  'type.fontFamily': 'fontFamilies',
  'type.fontWeight': 'fontWeights',
  'spacing.dimension': 'spacing',
  'radius.dimension': 'borderRadius',
  'shadow.shadow': 'boxShadow',
  'motion.duration': 'other',
  'motion.cubicBezier': 'other',
};

function studioValue(token: Token): unknown {
  switch (token.$type) {
    case 'dimension':
    case 'duration':
      return sizeText(token.$value);
    case 'fontFamily':
      return familyText(token.$value);
    case 'cubicBezier':
      return `cubic-bezier(${token.$value.join(', ')})`;
    case 'shadow': {
      const layers = shadowLayers(token).map((layer) => ({
        x: sizeText(layer.offsetX),
        y: sizeText(layer.offsetY),
        blur: sizeText(layer.blur),
        spread: sizeText(layer.spread),
        color: layer.color,
        type: layer.inset ? 'innerShadow' : 'dropShadow',
      }));
      return Array.isArray(token.$value) ? layers : layers[0];
    }
    default:
      return token.$value;
  }
}

const studioToken = (group: TokenGroup) => (token: DesignToken) => ({
  value: isReference(token.$value) ? token.$value : studioValue(token as Token),
  type: TYPES[`${group}.${token.$type}`],
  ...(token.$description ? { description: token.$description } : {}),
});

/** A tree written group by group, so each token knows the type Tokens Studio gives its group. */
function studioTree(tokens: Partial<Record<TokenGroup, unknown>>) {
  const out: Record<string, unknown> = {};
  for (const group of TokenGroupSchema.options) {
    const tree = tokens[group];
    if (isObject(tree) && Object.keys(tree).length > 0)
      Object.assign(out, treeJson({ [group]: tree }, studioToken(group)));
  }
  return out;
}

export function writeStudio(source: TokenSource): FormatFile[] {
  const out: Record<string, unknown> = { base: studioTree(source.tokens) };
  const order = ['base'];
  const themes: unknown[] = [];
  // The first option of a group is its default.
  for (const { name, context, overrides } of defaultFirst(source)) {
    const selected: Record<string, string> = { base: 'enabled' };
    if (overrides.length > 0) {
      const set = `${name}/${context}`;
      out[set] = studioTree(source.modifiers?.[name]?.contexts[context] ?? {});
      order.push(set);
      selected[set] = 'enabled';
    }
    themes.push({
      id: `${name}-${context}`,
      name: context,
      group: name,
      selectedTokenSets: selected,
    });
  }
  if (themes.length > 0) out.$themes = themes;
  out.$metadata = { tokenSetOrder: order };
  return [{ path: 'tokens.json', text: jsonText(out) }];
}
