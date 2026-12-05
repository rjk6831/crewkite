import {
  canonicalJson,
  type DesignToken,
  MODIFIER_CONTEXTS,
  nestTokens,
  type Token,
  TokenSchema,
  type TokenSource,
} from '@crewkite/contracts';
import {
  contextsOf,
  defaultsOf,
  descriptionOf,
  type FormatFile,
  type FormatRead,
  FormatRefusal,
  type Found,
  isObject,
  isReferenceText,
  jsonText,
  type Layer,
  layered,
  Reading,
  stem,
  withDefaults,
} from './model.ts';
import { PX_PER_REM } from './values.ts';
import { decodeValue, encodeValue, jsonFound, jsonObject, jsonTokens, treeJson } from './w3c.ts';

// Figma variables, through the W3C files Figma's variable import and export use. Figma keeps one
// collection with a mode per file, and every file holds every variable. So the base is
// default.tokens.json, each other context is a file named <modifier>-<context>.tokens.json with
// the whole set as that context sees it, and the reader keeps only the values that differ. A
// built-in modifier's default needs no file. Every brand has one, so its name survives.
//
// Figma's import takes sizes in px, durations in s, one font name and sRGB colors, so the writer
// converts rem at 16px and ms to s, keeps the first family and maps a color into sRGB. The value
// before the change goes under $extensions, and the reader takes it back while Figma's value still
// matches it, so a value edited in Figma wins. A default the files cannot show, such as a brand,
// is stated on default.tokens.json the same way.
//
// Figma's exports leave known gaps, and the reader repairs them and says so: a description under
// $extensions, an alias from another collection held only in com.figma.aliasData, an alias written
// with the collection's name in front, a color with components and no hex, and a size in spacing
// or radius written as a plain number.

const BASE = 'default.tokens.json';
/** File names Figma users give the default mode. */
const DEFAULTS = new Set(['default', 'base', 'mode-1', 'value']);
/** Mode names a Figma file commonly carries, and the context each one is. */
const NAMED: Record<string, [string, string]> = {
  light: ['theme', 'light'],
  dark: ['theme', 'dark'],
  'high-contrast': ['contrast', 'high'],
  comfortable: ['density', 'comfortable'],
  compact: ['density', 'compact'],
  'reduced-motion': ['motion', 'reduced'],
};
const MODIFIER = /^(brand|theme|contrast|density|motion)-(.+)$/i;

/** The mode a file's name gives: the base, a context, or none. */
function modeOf(path: string): 'base' | [string, string] | undefined {
  const raw = stem(path, '.tokens.json', '.json')
    .trim()
    .replace(/[\s_]+/g, '-');
  const name = raw.toLowerCase();
  if (DEFAULTS.has(name)) return 'base';
  const named = NAMED[name];
  if (named) return named;
  const match = MODIFIER.exec(raw);
  if (!match) return undefined;
  const modifier = (match[1] as string).toLowerCase();
  return [
    modifier,
    modifier === 'brand' ? (match[2] as string) : (match[2] as string).toLowerCase(),
  ];
}

const extension = (node: Record<string, unknown>, key: string): unknown => {
  const extensions = node.$extensions;
  if (!isObject(extensions)) return undefined;
  const figma = extensions['com.figma'];
  return extensions[`com.figma.${key}`] ?? (isObject(figma) ? figma[key] : undefined);
};

/** Where the writer keeps a value from before Figma's conversion. */
const ORIGINAL = 'com.crewkite.value';

/**
 * The value the writer converted, while Figma's value is still what that conversion gives. A
 * file can hold anything there, so a value the contract would refuse counts as none.
 */
function original(node: Record<string, unknown>, type: unknown): Token | undefined {
  const extensions = node.$extensions;
  if (!isObject(extensions) || !(ORIGINAL in extensions)) return undefined;
  const decoded = decodeValue(type, extensions[ORIGINAL]);
  if (!('token' in decoded) || !TokenSchema.safeParse(decoded.token).success) return undefined;
  const converted = figmaToken(decoded.token).$value;
  return canonicalJson(converted) === canonicalJson(node.$value) ? decoded.token : undefined;
}

const figmaRoot = (file: FormatFile) =>
  jsonObject(file, 'a Figma variables file: it holds no object');

function readMode(
  file: FormatFile,
  root: Record<string, unknown>,
  reading: Reading,
  keys: Set<string> | null,
): Found[] {
  const entries = jsonTokens(root, reading, { at: file.path });
  const own = keys ?? new Set(entries.map((entry) => entry.names.join('.')));
  return entries.map((entry) => {
    const at = `${file.path}: ${entry.names.join('.')}`;
    const node = entry.node;
    let description = node.$description;
    if (descriptionOf(description) === undefined) {
      const lifted = descriptionOf(extension(node, 'description'));
      if (lifted) {
        description = lifted;
        reading.repair(at, 'The description comes from $extensions, where the export put it.');
      }
    }
    const kept = original(node, entry.type);
    if (kept) return jsonFound(entry, file.path, { token: kept }, description);
    let value: unknown = node.$value;
    let type = entry.type;
    const alias = extension(node, 'aliasData');
    if (isObject(alias) && typeof alias.targetVariableName === 'string') {
      value = `{${alias.targetVariableName.split('/').join('.')}}`;
      reading.repair(
        at,
        `Refers to ${value} in ${typeof alias.targetVariableSetName === 'string' ? alias.targetVariableSetName : 'another collection'}, from com.figma.aliasData.`,
      );
    } else if (isReferenceText(value)) {
      const target = value.trim().slice(1, -1);
      const bare = target.slice(target.indexOf('.') + 1);
      if (!own.has(target) && target.includes('.') && own.has(bare)) {
        value = `{${bare}}`;
        reading.repair(at, `Refers to ${value}. The export wrote the collection's name in front.`);
      }
    } else if (
      type === 'color' &&
      isObject(value) &&
      typeof value.hex !== 'string' &&
      Array.isArray(value.components)
    )
      reading.repair(at, 'The color has no hex, so it is read from its components.');
    else if (
      type === 'number' &&
      typeof value === 'number' &&
      /^(?:spacing|radius)$/.test(entry.names[0] ?? '')
    ) {
      reading.repair(at, `${value} has no unit, and a size in ${entry.names[0]} reads as px.`);
      type = 'dimension';
      value = { value, unit: 'px' };
    }
    return jsonFound(entry, file.path, decodeValue(type, value), description);
  });
}

export function readFigma(files: readonly FormatFile[]): FormatRead {
  const reading = new Reading();
  const modes = files.map((file) => ({ file, mode: modeOf(file.path) }));
  const first =
    modes.find(({ mode }) => mode === 'base') ??
    modes.find(
      ({ mode }) =>
        Array.isArray(mode) &&
        mode[0] !== 'brand' &&
        MODIFIER_CONTEXTS[mode[0] as 'theme']?.[0] === mode[1],
    );
  if (!first)
    throw new FormatRefusal(
      'None of the files is the default mode. Name one default.tokens.json, or light.tokens.json for a theme.',
    );
  const root = figmaRoot(first.file);
  const base = readMode(first.file, root, reading, null);
  const keys = new Set(base.map((found) => found.key));
  const layers: Layer[] = [];
  for (const { file, mode } of modes) {
    if (!mode) {
      reading.skip(
        file.path,
        'names no mode CrewKite knows. Name it default, light, dark, high-contrast, compact, reduced-motion, or <modifier>-<context> such as brand-acme.',
      );
      continue;
    }
    if (mode === 'base') {
      if (file !== first.file)
        reading.skip(file.path, 'is a second default mode, so it is not read.');
      continue;
    }
    layers.push({
      modifier: mode[0],
      context: mode[1],
      at: file.path,
      whole: true,
      found: file === first.file ? base : readMode(file, figmaRoot(file), reading, keys),
    });
  }
  return reading.build(base, layers, defaultsOf(root));
}

/** A token as Figma's import takes it, with the value before any change under $extensions. */
function figmaToken(token: DesignToken): Record<string, unknown> {
  let written: DesignToken = token;
  const value = token.$value as unknown;
  if (token.$type === 'dimension' && isObject(value) && value.unit === 'rem')
    written = {
      ...token,
      $value: { value: (value.value as number) * PX_PER_REM, unit: 'px' },
    } as Token;
  if (token.$type === 'duration' && isObject(value) && value.unit === 'ms')
    written = { ...token, $value: { value: (value.value as number) / 1000, unit: 's' } } as Token;
  if (token.$type === 'fontFamily' && Array.isArray(value))
    written = { ...token, $value: value[0] } as Token;
  const $value = encodeValue(written, true);
  const before = encodeValue(token);
  return {
    $type: written.$type,
    $value,
    ...(written.$description ? { $description: written.$description } : {}),
    ...(canonicalJson($value) === canonicalJson(before)
      ? {}
      : { $extensions: { [ORIGINAL]: before } }),
  };
}

export function writeFigma(source: TokenSource): FormatFile[] {
  const file = (path: string, selection: Record<string, string>) => {
    const tree = treeJson(nestTokens(layered(source, selection)), figmaToken);
    return { path, text: jsonText(path === BASE ? withDefaults(tree, source) : tree) };
  };
  return [
    file(BASE, {}),
    ...contextsOf(source)
      .filter(({ name, isDefault }) => name === 'brand' || !isDefault)
      .map(({ name, context }) => file(`${name}-${context}.tokens.json`, { [name]: context })),
  ];
}
