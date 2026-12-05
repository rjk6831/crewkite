import {
  type DesignToken,
  flattenTokens,
  isReference,
  referencePath,
  type Token,
  type TokenSource,
} from '@crewkite/contracts';
import {
  type FormatFile,
  GENERATED,
  leftOutOf,
  modeSelections,
  resolvedOf,
  uniqueNames,
} from './model.ts';
import {
  camel,
  cssText,
  decimal as number,
  parseColor,
  points,
  shadowLayers,
  srgbOf,
  swiftString,
  weightOf,
} from './values.ts';

// Swift: one enum of static constants for SwiftUI. Colors are sRGB Color values, sizes CGFloat in
// points with a rem at 16, durations TimeInterval in seconds and weights Font.Weight. A reference
// is the constant it names. Each context that changes a value adds a nested enum with the values
// that differ, resolved, each naming the token it came from. A family list keeps its first name,
// since Font.custom takes one.

/** SwiftUI's weights by the hundred they stand for. */
const WEIGHT_NAMES = [
  'ultraLight',
  'thin',
  'light',
  'regular',
  'medium',
  'semibold',
  'bold',
  'heavy',
  'black',
];

function color(text: string): string | undefined {
  const parsed = parseColor(text);
  if (!parsed) return undefined;
  const [red, green, blue] = srgbOf(parsed).map(number);
  return `Color(.sRGB, red: ${red}, green: ${green}, blue: ${blue}, opacity: ${number(parsed.alpha)})`;
}

/** The constant's type annotation and value, or undefined when Swift has no form for it. */
function literal(token: Token): string | undefined {
  switch (token.$type) {
    case 'color': {
      const found = color(token.$value);
      return found && ` = ${found}`;
    }
    case 'dimension':
    case 'number':
      return `: CGFloat = ${token.$type === 'number' ? number(token.$value) : points(token.$value)}`;
    case 'duration':
      return `: TimeInterval = ${number(token.$value.unit === 'ms' ? token.$value.value / 1000 : token.$value.value)}`;
    case 'fontFamily':
      return ` = ${swiftString(typeof token.$value === 'string' ? token.$value : token.$value[0])}`;
    case 'fontWeight': {
      const index = Math.min(8, Math.max(0, Math.round(weightOf(token.$value) / 100) - 1));
      return ` = Font.Weight.${WEIGHT_NAMES[index]}`;
    }
    case 'cubicBezier': {
      const [x1, y1, x2, y2] = token.$value.map(number);
      return ` = (x1: ${x1}, y1: ${y1}, x2: ${x2}, y2: ${y2})`;
    }
    case 'shadow': {
      const layers = shadowLayers(token).map((layer) => {
        const found = color(layer.color);
        return (
          found &&
          `DesignShadow(color: ${found}, x: ${points(layer.offsetX)}, y: ${points(layer.offsetY)}, blur: ${points(layer.blur)}, spread: ${points(layer.spread)})`
        );
      });
      return layers.every(Boolean) ? ` = [${layers.join(', ')}]` : undefined;
    }
  }
}

const SHADOW = [
  '/// One layer of a shadow. SwiftUI takes the blur as a radius and has no spread.',
  'public struct DesignShadow: Sendable {',
  '    public let color: Color',
  '    public let x: CGFloat',
  '    public let y: CGFloat',
  '    public let blur: CGFloat',
  '    public let spread: CGFloat',
  '}',
].join('\n');

function constant(
  name: string,
  path: string,
  token: DesignToken,
  indent: string,
  names: Map<string, string>,
  refers?: string,
  mode?: string,
): string[] {
  const doc = token.$description ? [`${indent}/// ${token.$description}`] : [];
  const target = isReference(token.$value)
    ? names.get(referencePath(token.$value as string))
    : undefined;
  if (target) return [...doc, `${indent}public static let ${name} = ${target}`];
  const value = isReference(token.$value) ? undefined : literal(token as Token);
  if (!value) return [`${indent}// ${refused(mode ? `${path} in ${mode}` : path, token)}`];
  return [...doc, `${indent}public static let ${name}${value}${refers ? ` // {${refers}}` : ''}`];
}

const refused = (name: string, token: DesignToken) =>
  `${name} is left out: ${cssText(token as Token)} has no Swift value.`;

export function writeSwift(source: TokenSource): FormatFile[] {
  const flat = flattenTokens(source.tokens);
  const { kept, clashes } = uniqueNames(flat, (path) => camel(path));
  const { left, held } = leftOutOf(kept, ({ token }, name) =>
    literal(token as Token) ? undefined : refused(name, token),
  );
  const names = new Map(held.map((item) => [item.path, item.name]));
  const body = kept.flatMap(({ name, path, token }) => {
    const note = left.get(path);
    return note ? [`    // ${note}`] : constant(name, path, token, '    ', names);
  });
  const defaults = new Map(resolvedOf(source).map((item) => [item.path, cssText(item.token)]));
  const modes = uniqueNames(modeSelections(source), (path) => camel(path, true));
  for (const { name: mode, path: context, selection } of modes.kept) {
    const changed = resolvedOf(source, selection).filter(
      (item) => names.has(item.path) && cssText(item.token) !== defaults.get(item.path),
    );
    if (changed.length === 0) continue;
    body.push(
      '',
      `    public enum ${mode} {`,
      ...changed.flatMap((item) =>
        constant(
          names.get(item.path) as string,
          item.path,
          item.token,
          '        ',
          names,
          item.refers,
          context.replace('-', ' '),
        ),
      ),
      '    }',
    );
  }
  const shadows = flat.some(({ token }) => token.$type === 'shadow');
  const text = [
    GENERATED,
    'import SwiftUI',
    ...(shadows ? [SHADOW] : []),
    [
      ...[...clashes, ...modes.clashes].map((clash) => `// ${clash}`),
      'public enum DesignTokens {',
      ...body,
      '}',
    ].join('\n'),
  ].join('\n\n');
  return [{ path: 'DesignTokens.swift', text: `${text}\n` }];
}
