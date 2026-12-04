import {
  type DesignToken,
  isReference,
  type Token,
  type TokenGroup,
  type TokenSource,
} from '@crewkite/contracts';
import {
  contextsOf,
  defaultsOf,
  type FormatFile,
  type FormatRead,
  FormatRefusal,
  type Found,
  GROUPS,
  isReferenceText,
  jsonText,
  type Layer,
  Reading,
  stem,
  type Value,
  withDefaults,
} from './model.ts';
import { readCssValue, shadowLayers, sizeText } from './values.ts';
import { decodeValue, jsonFound, jsonObject, jsonTokens, treeJson } from './w3c.ts';

// Style Dictionary token files, in its classic form (`value`, `type`, `comment`) and its W3C form
// (`$value`, `$type`, `$description`). Style Dictionary has no modes of its own: projects keep one
// source file per theme and build each one. So the writer writes the base to tokens.json and each
// context that sets values to tokens.<modifier>-<context>.json, every brand included, and the
// reader takes the same names back. A default the files cannot show, such as a dark theme by
// default or a brand, is stated under $extensions on the base file's root. With none stated, the
// default reads as light, default, comfortable or full, and as the first brand file given.
//
// A classic token without a type takes one from its value, read the way the CSS reader reads it,
// when its path starts with one of the six groups. A reference written the old way, with `.value`
// at the end, is repaired.

const MODE = /\.(brand|theme|contrast|density|motion)-([A-Za-z0-9_-]+)$/;

function fileTokens(file: FormatFile, root: Record<string, unknown>, reading: Reading): Found[] {
  return jsonTokens(root, reading, { at: file.path, classic: true }).map((entry) => {
    const node = entry.node;
    const at = `${file.path}: ${entry.names.join('.')}`;
    let value = '$value' in node ? node.$value : node.value;
    if (typeof value === 'string' && /^\{[^{}]+\.value\}$/.test(value.trim())) {
      value = `${value.trim().slice(0, -'.value}'.length)}}`;
      reading.repair(at, `Refers to ${value}. The old form ends the reference with .value.`);
    }
    let decoded: Value;
    if (entry.type !== undefined || isReferenceText(value))
      decoded = decodeValue(entry.type, value);
    else {
      const group = entry.names[0] ?? '';
      const parsed =
        GROUPS.has(group) && (typeof value === 'string' || typeof value === 'number')
          ? readCssValue(group as TokenGroup, entry.names.at(-1) ?? '', String(value))
          : { reason: 'has no type, and its path names no group that says one.' };
      decoded = 'token' in parsed ? { token: parsed.token } : parsed;
    }
    return jsonFound(entry, file.path, decoded, node.$description ?? node.comment);
  });
}

export function readStyleDictionary(files: readonly FormatFile[]): FormatRead {
  const reading = new Reading();
  const base = new Map<string, Found>();
  const layers: Layer[] = [];
  const defaults: Record<string, string> = {};
  for (const file of files) {
    const mode = MODE.exec(stem(file.path, '.json'));
    const root = jsonObject(file, 'a Style Dictionary token file: it holds no object');
    const found = fileTokens(file, root, reading);
    if (!mode) Object.assign(defaults, defaultsOf(root));
    if (mode)
      layers.push({
        modifier: mode[1] as string,
        context: mode[2] as string,
        at: file.path,
        found,
      });
    // A later source file sets a value again, and the later one wins, as Style Dictionary merges.
    else
      for (const item of found) {
        base.delete(item.key);
        base.set(item.key, item);
      }
  }
  if (files.length > 0 && files.every((file) => MODE.test(stem(file.path, '.json'))))
    throw new FormatRefusal('Every file is a mode. Add the base file, such as tokens.json.');
  return reading.build([...base.values()], layers, defaults);
}

function classicValue(token: Token): unknown {
  switch (token.$type) {
    case 'dimension':
    case 'duration':
      return sizeText(token.$value);
    case 'shadow': {
      const layers = shadowLayers(token).map((layer) => ({
        color: layer.color,
        offsetX: sizeText(layer.offsetX),
        offsetY: sizeText(layer.offsetY),
        blur: sizeText(layer.blur),
        spread: sizeText(layer.spread),
        ...(layer.inset ? { inset: true } : {}),
      }));
      return Array.isArray(token.$value) ? layers : layers[0];
    }
    default:
      return token.$value;
  }
}

const classicToken = (token: DesignToken) => ({
  value: isReference(token.$value) ? token.$value : classicValue(token as Token),
  type: token.$type,
  ...(token.$description ? { comment: token.$description } : {}),
});

export function writeStyleDictionary(source: TokenSource): FormatFile[] {
  const files = [
    {
      path: 'tokens.json',
      text: jsonText(withDefaults(treeJson(source.tokens, classicToken), source)),
    },
  ];
  for (const { name, context, overrides } of contextsOf(source))
    if (overrides.length > 0 || name === 'brand')
      files.push({
        path: `tokens.${name}-${context}.json`,
        text: jsonText(treeJson(source.modifiers?.[name]?.contexts[context] ?? {}, classicToken)),
      });
  return files;
}
