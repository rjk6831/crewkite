import {
  type DesignToken,
  type FlatToken,
  flattenTokens,
  isReference,
  referencePath,
  type Token,
  type TokenSource,
} from '@crewkite/contracts';
import {
  contextsOf,
  type FormatFile,
  GENERATED,
  leftOutOf,
  modeSelections,
  resolvedOf,
  uniqueNames,
} from './model.ts';
import {
  blockText,
  camel,
  cssText,
  kotlinString,
  decimal as number,
  parseColor,
  points as size,
  srgbOf,
  weightOf,
  xmlComment,
} from './values.ts';

// Android: a Jetpack Compose object and resource XML. Compose takes colors as Color(0xAARRGGBB),
// spacing and radius in dp, type sizes in sp with a rem at 16, weights as FontWeight, durations
// in milliseconds and curves as CubicBezierEasing. A reference reads its target through a getter,
// so the order of the object never matters. Compose has no shadow value, so a shadow is a comment.
// A context that changes a value adds a nested object with the resolved values that differ.
//
// colors.xml and dimens.xml hold the colors and sizes, a reference as @color/ or @dimen/. The
// dark theme's values go to values-night, where Android resolves each reference again, so a
// semantic color that names a primitive follows the primitive's night value.

const float = (value: number) => `${number(value)}f`;

function argb(text: string): string | undefined {
  const parsed = parseColor(text);
  if (!parsed) return undefined;
  const byte = (value: number) =>
    Math.round(Math.min(1, Math.max(0, value)) * 255)
      .toString(16)
      .padStart(2, '0')
      .toUpperCase();
  return `${byte(parsed.alpha)}${srgbOf(parsed).map(byte).join('')}`;
}

/** A Compose value and the import it needs, or undefined when Compose has none. */
function compose(
  group: string,
  token: Token,
): { value: string; uses: string[]; plain?: true } | undefined {
  switch (token.$type) {
    case 'color': {
      const found = argb(token.$value);
      return found
        ? { value: `Color(0x${found})`, uses: ['androidx.compose.ui.graphics.Color'] }
        : undefined;
    }
    case 'dimension':
      return group === 'type'
        ? { value: `${size(token.$value)}.sp`, uses: ['androidx.compose.ui.unit.sp'] }
        : { value: `${size(token.$value)}.dp`, uses: ['androidx.compose.ui.unit.dp'] };
    case 'fontFamily':
      return {
        value: kotlinString(typeof token.$value === 'string' ? token.$value : token.$value[0]),
        uses: [],
        plain: true,
      };
    case 'fontWeight':
      return {
        value: `FontWeight(${weightOf(token.$value)})`,
        uses: ['androidx.compose.ui.text.font.FontWeight'],
      };
    case 'number':
      return { value: float(token.$value), uses: [], plain: true };
    case 'duration':
      return {
        value: String(
          Math.round(token.$value.unit === 's' ? token.$value.value * 1000 : token.$value.value),
        ),
        uses: [],
        plain: true,
      };
    case 'cubicBezier':
      return {
        value: `CubicBezierEasing(${token.$value.map(float).join(', ')})`,
        uses: ['androidx.compose.animation.core.CubicBezierEasing'],
      };
    case 'shadow':
      return undefined;
  }
}

function property(
  item: FlatToken & { name: string },
  indent: string,
  names: Map<string, string>,
  uses: Set<string>,
  refers?: string,
  mode?: string,
): string[] {
  const { name, group, path, token } = item;
  const doc = token.$description ? [`${indent}/** ${blockText(token.$description)} */`] : [];
  const target = isReference(token.$value)
    ? names.get(referencePath(token.$value as string))
    : undefined;
  if (target) return [...doc, `${indent}val ${name} get() = ${target}`];
  const value = isReference(token.$value) ? undefined : compose(group, token as Token);
  if (!value)
    return [`${indent}// ${refused(mode ? `${path} in ${mode}` : path, token, 'Compose')}`];
  for (const use of value.uses) uses.add(use);
  return [
    ...doc,
    `${indent}${value.plain ? 'const val' : 'val'} ${name} = ${value.value}${refers ? ` // {${refers}}` : ''}`,
  ];
}

const refused = (name: string, token: DesignToken, by: string) =>
  `${name} is left out: ${cssText(token as Token)} has no ${by} value.`;

function kotlin(source: TokenSource): FormatFile {
  const { kept, clashes } = uniqueNames(flattenTokens(source.tokens), (path) => camel(path, true));
  const { left, held } = leftOutOf(kept, ({ group, token }, name) =>
    compose(group, token as Token) ? undefined : refused(name, token, 'Compose'),
  );
  const names = new Map(held.map((item) => [item.path, item.name]));
  const uses = new Set<string>();
  const body = kept.flatMap((item) => {
    const note = left.get(item.path);
    return note ? [`    // ${note}`] : property(item, '    ', names, uses);
  });
  const defaults = new Map(resolvedOf(source).map((item) => [item.path, cssText(item.token)]));
  // A token's name starts with its group, so the Mode in front keeps a mode's object apart from
  // every token, as motion.reduced and the reduced motion mode would both be MotionReduced.
  const modes = uniqueNames(modeSelections(source), (path) => `Mode${camel(path, true)}`);
  for (const { name: mode, path: context, selection } of modes.kept) {
    const changed = resolvedOf(source, selection).filter(
      (item) => names.has(item.path) && cssText(item.token) !== defaults.get(item.path),
    );
    if (changed.length === 0) continue;
    body.push(
      '',
      `    object ${mode} {`,
      ...changed.flatMap((item) =>
        property(
          { ...item, name: names.get(item.path) as string },
          '        ',
          names,
          uses,
          item.refers,
          context.replace('-', ' '),
        ),
      ),
      '    }',
    );
  }
  const text = [
    GENERATED,
    [...uses]
      .sort()
      .map((use) => `import ${use}`)
      .join('\n'),
    [
      ...[...clashes, ...modes.clashes].map((clash) => `// ${clash}`),
      'object DesignTokens {',
      ...body,
      '}',
    ].join('\n'),
  ]
    .filter(Boolean)
    .join('\n\n');
  return { path: 'DesignTokens.kt', text: `${text}\n` };
}

// Resource XML.

const resourceName = (path: string) => path.toLowerCase().replace(/[.-]/g, '_');
const xmlText = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

type Kind = 'color' | 'dimen';
const kindOf = (token: DesignToken): Kind | undefined =>
  token.$type === 'color' ? 'color' : token.$type === 'dimension' ? 'dimen' : undefined;

function resource(
  item: FlatToken & { name: string },
  names: Map<string, string>,
  noteOf: (item: FlatToken, mode?: string) => string | undefined,
  mode?: string,
): string[] {
  const { name, group, path, token } = item;
  const kind = kindOf(token) as Kind;
  const note = noteOf(item, mode);
  if (note) return [`    ${xmlComment(note)}`];
  const doc = token.$description ? [`    ${xmlComment(token.$description)}`] : [];
  let value: string | undefined;
  if (isReference(token.$value)) {
    const target = names.get(referencePath(token.$value as string));
    value = target && `@${kind}/${target}`;
  } else if (kind === 'color') {
    const found = argb(token.$value as string);
    value = found && `#${found}`;
  } else
    value = `${size(token.$value as { value: number; unit: string })}${group === 'type' ? 'sp' : 'dp'}`;
  if (!value)
    return [`    ${xmlComment(refused(mode ? `${path} in ${mode}` : path, token, 'Android'))}`];
  return [...doc, `    <${kind} name="${name}">${xmlText(value)}</${kind}>`];
}

function resources(
  items: readonly (FlatToken & { name: string })[],
  names: Map<string, string>,
  noteOf: (item: FlatToken, mode?: string) => string | undefined,
  extra: string[],
  mode?: string,
) {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<resources>',
    ...extra.map((line) => `    ${xmlComment(line)}`),
    ...items.flatMap((item) => resource(item, names, noteOf, mode)),
    '</resources>',
    '',
  ].join('\n');
}

function xml(source: TokenSource): FormatFile[] {
  const files: FormatFile[] = [];
  const all = flattenTokens(source.tokens).filter(({ token }) => kindOf(token));
  const { kept, clashes } = uniqueNames(all, resourceName);
  const { held, noteOf } = leftOutOf(kept, ({ token }, name) =>
    token.$type === 'color' && !argb(token.$value) ? refused(name, token, 'Android') : undefined,
  );
  const names = new Map(held.map((item) => [item.path, item.name]));
  const dark = contextsOf(source).find(
    ({ name, context, isDefault }) => name === 'theme' && context === 'dark' && !isDefault,
  );
  for (const kind of ['color', 'dimen'] as const) {
    const items = kept.filter(({ token }) => kindOf(token) === kind);
    if (items.length === 0) continue;
    const file = kind === 'color' ? 'colors.xml' : 'dimens.xml';
    files.push({
      path: `res/values/${file}`,
      text: resources(items, names, noteOf, files.length === 0 ? clashes : []),
    });
    const night = (dark?.overrides ?? []).flatMap((flat) => {
      const name = names.get(flat.path);
      return name && kindOf(flat.token) === kind ? [{ ...flat, name }] : [];
    });
    if (night.length > 0)
      files.push({
        path: `res/values-night/${file}`,
        text: resources(night, names, noteOf, [], 'theme dark'),
      });
  }
  return files;
}

export function writeAndroid(source: TokenSource): FormatFile[] {
  return [kotlin(source), ...xml(source)];
}
