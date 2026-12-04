import { createHash } from 'node:crypto';
import {
  type DesignSystem,
  flattenTokens,
  isReferenceToken,
  ModifierNameSchema,
  modeName,
  referencePath,
  resolveTokens,
  type Token,
  TokenGroupSchema,
  tokenSetsByMode,
} from '@crewkite/contracts';
import type { Store } from '../store/index.ts';

// Every writing turn on every provider gets the same text for a saved version, so the version a
// turn records says exactly what the model read. Groups keep their fixed order, token paths are
// sorted, and components and rules keep the order the person gave them. The brief has no blank
// line inside, so it reads as one section next to the rules and notes around it. A model reads
// each value plainly: a token that refers to another shows the resolved value and names the token
// it comes from, so no reader has to follow references. A token that a mode changes lists that
// mode's value after its own.

const HEAD =
  'Design system for this project. Use its tokens for every color, type, spacing, radius, shadow and motion value, and refer to them the way the code already does, such as CSS custom properties or theme keys. Follow its component and written rules. When no token fits, say which value you used and why.';

const REFERENCES =
  'Some tokens take their value from another token, named after the value. In code, use the token whose name says what it is for.';

const MODES =
  'Some tokens change with a mode, such as a dark theme or high contrast. Each lists its value in another mode after a semicolon. In code, set the token again for that mode and keep reading the token.';

/** The design system as a writing turn reads it. The same system always gives the same text. */
export function designBrief(system: DesignSystem): string {
  const resolved = resolveTokens(system);
  // The first set is the default modes, which `resolved` already holds.
  const modes = tokenSetsByMode(system).slice(1);
  const written = new Map(flattenTokens(system.tokens).map(({ path, token }) => [path, token]));
  // Schema 1 holds no references: there a value in braces is plain text.
  const source = (path: string) => {
    const token = written.get(path);
    return token && system.schema !== 1 && isReferenceToken(token)
      ? referencePath(token.$value as string)
      : null;
  };
  const tokens = TokenGroupSchema.options.flatMap((group) =>
    Object.entries(resolved[group])
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, token]) => {
        const from = source(`${group}.${name}`);
        const value = tokenValue(token);
        const other = modes.flatMap(({ selection, tokens }) => {
          const there = tokenValue(tokens[group][name] as Token);
          return there === value ? [] : [`; ${modeName(selection)}: ${there}`];
        });
        return `${group}.${name}: ${value}${from ? `, from ${from}` : ''}${token.$description ? ` (${token.$description})` : ''}${other.join('')}`;
      }),
  );
  const modifiers = ModifierNameSchema.options.flatMap((name) => {
    const modifier = system.modifiers?.[name];
    if (!modifier) return [];
    const others = Object.keys(modifier.contexts).filter((context) => context !== modifier.default);
    return [[`${name} ${modifier.default} (default)`, ...others].join(', ')];
  });
  return [
    HEAD,
    ...([...written.keys()].some(source) ? [REFERENCES] : []),
    ...(modifiers.length ? [MODES, `Modes: ${modifiers.join('; ')}`] : []),
    ...(tokens.length ? ['Tokens:', ...tokens] : []),
    ...ruleLines(
      'Component rules:',
      system.components.map((item) => ({ ...item, title: item.name })),
    ),
    ...ruleLines(
      'Written rules:',
      system.rules.map((item) => ({ ...item, title: item.text })),
    ),
  ].join('\n');
}

/** The SHA-256 of the brief, so a check can show every provider received the same text. */
export function designBriefHash(system: DesignSystem): string {
  return createHash('sha256').update(designBrief(system)).digest('hex');
}

/**
 * The brief a writing turn receives and the version it names, or null when the project has no
 * design system or its delivery is off. It reads the saved version, never the file, so an edit
 * on disk reaches no turn until someone saves it.
 */
export function deliveredDesign(
  store: Store,
  projectId: string,
): { designSystem: { version: number; versionHash: string }; brief: string } | null {
  const record = store.designSystem(projectId);
  if (!record?.delivery) return null;
  const saved = store.designSystemVersion(projectId, record.version);
  // Sending nothing here would let a turn write without the system the person turned on.
  if (!saved)
    throw Error(
      `Version ${record.version} of the design system is missing. Save the design system again, or turn off its delivery.`,
    );
  return {
    designSystem: { version: record.version, versionHash: record.versionHash },
    brief: designBrief(saved.system),
  };
}

function ruleLines(
  head: string,
  items: readonly {
    title: string;
    do: readonly string[];
    dont: readonly string[];
    example: string;
  }[],
): string[] {
  if (!items.length) return [];
  return [
    head,
    ...items.flatMap((item) => [
      `- ${item.title}`,
      ...item.do.map((line) => `  Do: ${line}`),
      ...item.dont.map((line) => `  Do not: ${line}`),
      // An example may span lines. Indenting each one keeps it inside its rule.
      `  Example: ${item.example
        .trim()
        .split(/\r\n|\r|\n/)
        .join('\n    ')}`,
    ]),
  ];
}

const size = (value: { value: number; unit: string }) => `${value.value}${value.unit}`;

/** A token's value in CSS terms, which is how most code in a project spells it. */
function tokenValue(token: Token): string {
  switch (token.$type) {
    case 'color':
      return token.$value;
    case 'dimension':
    case 'duration':
      return size(token.$value);
    case 'fontFamily':
      return typeof token.$value === 'string' ? token.$value : token.$value.join(', ');
    case 'fontWeight':
    case 'number':
      return String(token.$value);
    case 'cubicBezier':
      return `cubic-bezier(${token.$value.join(', ')})`;
    case 'shadow':
      return [token.$value]
        .flat()
        .map((layer) =>
          [
            ...(layer.inset ? ['inset'] : []),
            size(layer.offsetX),
            size(layer.offsetY),
            size(layer.blur),
            size(layer.spread),
            layer.color,
          ].join(' '),
        )
        .join(', ');
  }
}
