import { z } from 'zod';

// The tokens of a project's design system and the pure functions that read them. A token follows
// the W3C design tokens format: `$type`, `$value` and an optional `$description`. Groups nest
// under six fixed top-level groups, so the design check still knows where to look. A value may
// refer to another token of the same `$type` as `{group.path}`. Tiers are read from those
// references and never stored, so a file cannot claim a tier its references do not show.
//
// Every reader that needs plain values goes through `resolveTokens`, which follows references and
// refuses a cycle, a missing target or a `$type` that differs, naming the token.

const line = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine(
      (value) => value.isWellFormed() && !/\p{Cc}/u.test(value),
      'One line of text without control characters.',
    );

/** The most tokens one top-level group holds, nested ones included. */
export const MAX_GROUP_TOKENS = 200;
/** The most names a token path has below its top-level group. */
export const MAX_TOKEN_DEPTH = 6;

const NAME = '[A-Za-z0-9][A-Za-z0-9_-]{0,63}';
const GROUPS = 'color|type|spacing|radius|shadow|motion';
export const TokenNameSchema = z.string().regex(new RegExp(`^${NAME}$`));
export const TokenGroupSchema = z.enum(['color', 'type', 'spacing', 'radius', 'shadow', 'motion']);
export type TokenGroup = z.infer<typeof TokenGroupSchema>;
/** A token by its path, such as `color.accent` or `color.brand.500`. */
export const TokenPathSchema = z
  .string()
  .regex(new RegExp(`^(?:${GROUPS})(?:\\.${NAME}){1,${MAX_TOKEN_DEPTH}}$`));
/** A reference to another token, as the format writes it: `{color.brand.500}`. */
export const TokenReferenceSchema = z
  .string()
  .regex(
    new RegExp(`^\\{(?:${GROUPS})(?:\\.${NAME}){1,${MAX_TOKEN_DEPTH}}\\}$`),
    'A reference is a token path in braces, such as {color.accent}.',
  );

/** Whether a `$value` is written as a reference. A value in braces is never a literal. */
export const isReference = (value: unknown): boolean =>
  typeof value === 'string' && value.startsWith('{') && value.endsWith('}');
/** The path a reference names: `{color.accent}` names `color.accent`. */
export const referencePath = (value: string) => value.slice(1, -1);

const description = { $description: line(500).optional() };
const dimension = z.strictObject({ value: z.number(), unit: z.enum(['px', 'rem']) });
const unit = z.number().min(0).max(1);

/**
 * The token schemas around one color rule. Schema 2 refuses a color in braces, since there braces
 * mark a reference. Schema 1 reads with 0.3.0's rules, where a value in braces is plain text.
 */
function literals(color: z.ZodType<string>) {
  const shadowLayer = z.strictObject({
    color,
    offsetX: dimension,
    offsetY: dimension,
    blur: dimension,
    spread: dimension,
    inset: z.boolean().optional(),
  });
  const ColorTokenSchema = z.strictObject({
    $type: z.literal('color'),
    $value: color,
    ...description,
  });
  const DimensionTokenSchema = z.strictObject({
    $type: z.literal('dimension'),
    $value: dimension,
    ...description,
  });
  const FontFamilyTokenSchema = z.strictObject({
    $type: z.literal('fontFamily'),
    $value: z.union([line(100), z.array(line(100)).min(1).max(20)]),
    ...description,
  });
  const FontWeightTokenSchema = z.strictObject({
    $type: z.literal('fontWeight'),
    $value: z.union([
      z.number().int().min(1).max(1000),
      z.enum([
        'thin',
        'hairline',
        'extra-light',
        'ultra-light',
        'light',
        'normal',
        'regular',
        'book',
        'medium',
        'semi-bold',
        'demi-bold',
        'bold',
        'extra-bold',
        'ultra-bold',
        'black',
        'heavy',
        'extra-black',
        'ultra-black',
      ]),
    ]),
    ...description,
  });
  const DurationTokenSchema = z.strictObject({
    $type: z.literal('duration'),
    $value: z.strictObject({ value: z.number().nonnegative(), unit: z.enum(['ms', 's']) }),
    ...description,
  });
  const CubicBezierTokenSchema = z.strictObject({
    $type: z.literal('cubicBezier'),
    $value: z.tuple([unit, z.number(), unit, z.number()]),
    ...description,
  });
  const ShadowTokenSchema = z.strictObject({
    $type: z.literal('shadow'),
    $value: z.union([shadowLayer, z.array(shadowLayer).min(1).max(8)]),
    ...description,
  });
  const NumberTokenSchema = z.strictObject({
    $type: z.literal('number'),
    $value: z.number(),
    ...description,
  });
  return {
    any: z.discriminatedUnion('$type', [
      ColorTokenSchema,
      DimensionTokenSchema,
      FontFamilyTokenSchema,
      FontWeightTokenSchema,
      DurationTokenSchema,
      CubicBezierTokenSchema,
      ShadowTokenSchema,
      NumberTokenSchema,
    ]),
    groups: {
      color: ColorTokenSchema,
      type: z.discriminatedUnion('$type', [
        FontFamilyTokenSchema,
        FontWeightTokenSchema,
        DimensionTokenSchema,
        NumberTokenSchema,
      ]),
      spacing: DimensionTokenSchema,
      radius: DimensionTokenSchema,
      shadow: ShadowTokenSchema,
      motion: z.discriminatedUnion('$type', [DurationTokenSchema, CubicBezierTokenSchema]),
    },
  };
}

const LITERAL = literals(
  line(100).refine(
    (value) => !isReference(value),
    'A value in braces is a reference to another token.',
  ),
);
const PLAIN = literals(line(100));

/** A token that holds its own value. */
export const TokenSchema = LITERAL.any;
export type Token = z.infer<typeof TokenSchema>;
export type TokenType = Token['$type'];

/** The `$type`s each top-level group holds. */
export const GROUP_TYPES = {
  color: ['color'],
  /** Families, weights, sizes and line heights. */
  type: ['fontFamily', 'fontWeight', 'dimension', 'number'],
  spacing: ['dimension'],
  radius: ['dimension'],
  shadow: ['shadow'],
  motion: ['duration', 'cubicBezier'],
} as const satisfies Record<TokenGroup, readonly TokenType[]>;

const LITERALS = LITERAL.groups;

/** A token of `G` that holds its own value. */
export type GroupToken<G extends TokenGroup> = Extract<
  Token,
  { $type: (typeof GROUP_TYPES)[G][number] }
>;
/** A token whose value is another token's, by reference. It states its own `$type`. */
export type ReferenceToken<T extends TokenType = TokenType> = {
  $type: T;
  $value: string;
  $description?: string;
};
/** A token as the file holds it: its own value or a reference. */
export type DesignToken = Token | ReferenceToken;
export type GroupDesignToken<G extends TokenGroup> =
  | GroupToken<G>
  | ReferenceToken<GroupToken<G>['$type']>;
/** Tokens and nested groups by name. A node with `$value` is a token. */
export type TokenTree<T> = { [name: string]: T | TokenTree<T> };
/** The six top-level groups as the file holds them. */
export type DesignTokens = { [G in TokenGroup]: TokenTree<GroupDesignToken<G>> };
/** Plain values by path inside each group, such as `color['brand.500']`. No value refers on. */
export type TokenSet = { [G in TokenGroup]: Record<string, GroupToken<G>> };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
/** Whether a tree node is a token. A group never holds `$value`. */
export const isTokenNode = <T>(node: T | TokenTree<T>): node is T =>
  isObject(node) && '$value' in node;
/**
 * Whether a token refers to another. It narrows nothing: a color token has a string value too, so
 * only the braces tell the two apart.
 */
export const isReferenceToken = (token: DesignToken): boolean => isReference(token.$value);

/** One token of `group`, its own value or a reference, for a caller that builds a tree. */
export function groupTokenSchema<G extends TokenGroup>(group: G) {
  const reference = z.strictObject({
    $type: z.enum(GROUP_TYPES[group] as unknown as [TokenType, ...TokenType[]]),
    $value: TokenReferenceSchema,
    ...description,
  });
  const literal = LITERALS[group];
  // The two shapes differ only in `$value`, so the value picks the schema and its problem keeps
  // its own path and message. A union would report both shapes as one vague problem.
  return z
    .custom<unknown>(isObject, 'A token is an object with $type and $value.')
    .transform((value, context): GroupDesignToken<G> => {
      const parsed = (
        isReference((value as { $value?: unknown }).$value) ? reference : literal
      ).safeParse(value);
      if (parsed.success) return parsed.data as GroupDesignToken<G>;
      for (const issue of parsed.error.issues)
        context.issues.push({
          code: 'custom',
          message: issue.message,
          input: value,
          path: issue.path,
        });
      return z.NEVER;
    });
}

/** A top-level group: tokens and groups nested up to MAX_TOKEN_DEPTH names deep. */
function treeSchema<G extends TokenGroup>(group: G) {
  const token = groupTokenSchema(group);
  return z
    .custom<unknown>(isObject, 'A token group is an object.')
    .transform((value, context): TokenTree<GroupDesignToken<G>> => {
      let count = 0;
      const walk = (node: Record<string, unknown>, path: string[]) => {
        const out: TokenTree<GroupDesignToken<G>> = {};
        for (const [name, child] of Object.entries(node)) {
          const at = [...path, name];
          const problem = (message: string, where: PropertyKey[] = at) =>
            context.issues.push({ code: 'custom', message, input: child, path: where });
          if (!TokenNameSchema.safeParse(name).success)
            problem('A name has letters, digits, - and _, and starts with a letter or digit.');
          else if (!isObject(child)) problem('A token is an object with $type and $value.');
          else if ('$value' in child) {
            const parsed = token.safeParse(child);
            if (!parsed.success)
              for (const issue of parsed.error.issues)
                problem(issue.message, [...at, ...issue.path]);
            else {
              out[name] = parsed.data;
              count++;
            }
          } else if (at.length >= MAX_TOKEN_DEPTH)
            problem(`Groups nest at most ${MAX_TOKEN_DEPTH} names below ${group}.`);
          else if (Object.keys(child).length === 0) problem('A nested group holds a token.');
          else out[name] = walk(child, at);
        }
        return out;
      };
      const tree = walk(value as Record<string, unknown>, []);
      if (count > MAX_GROUP_TOKENS)
        context.issues.push({
          code: 'custom',
          message: `A group holds at most ${MAX_GROUP_TOKENS} tokens.`,
          input: value,
          path: [],
        });
      return tree;
    });
}

export const DesignTokensSchema = z.strictObject({
  color: treeSchema('color'),
  type: treeSchema('type'),
  spacing: treeSchema('spacing'),
  radius: treeSchema('radius'),
  shadow: treeSchema('shadow'),
  motion: treeSchema('motion'),
});

const flat = <T extends z.ZodType>(token: T) =>
  z
    .record(TokenNameSchema, token)
    .refine(
      (tokens) => Object.keys(tokens).length <= MAX_GROUP_TOKENS,
      `A group holds at most ${MAX_GROUP_TOKENS} tokens.`,
    );
/**
 * Tokens as schema 1 holds them, read with 0.3.0's rules: flat groups and no references, so a value
 * in braces is plain text. A file 0.3.0 saved reads here exactly as it read there.
 */
export const SchemaOneTokensSchema = z.strictObject({
  color: flat(PLAIN.groups.color),
  type: flat(PLAIN.groups.type),
  spacing: flat(PLAIN.groups.spacing),
  radius: flat(PLAIN.groups.radius),
  shadow: flat(PLAIN.groups.shadow),
  motion: flat(PLAIN.groups.motion),
});

// Modes follow the W3C resolver module. A modifier picks one of its contexts, and a context sets
// new values for tokens the base already holds. A context adds no token, so every combination has
// the same paths and a reader can switch modes without a missing name. The base and every context
// live in one file, so one version hash covers every value a turn could see.

/** Modifiers in the order they apply. Where two set the same token, the later one wins. */
export const ModifierNameSchema = z.enum(['brand', 'theme', 'contrast', 'density', 'motion']);
export type ModifierName = z.infer<typeof ModifierNameSchema>;
/** The contexts of each built-in modifier. A project names its own brands. */
export const MODIFIER_CONTEXTS = {
  theme: ['light', 'dark'],
  contrast: ['default', 'high'],
  density: ['comfortable', 'compact'],
  motion: ['full', 'reduced'],
} as const;
/** The most brands one design system holds. */
export const MAX_BRANDS = 12;

/** The values one context sets, by the same paths as the tokens. */
export const TokenOverridesSchema = DesignTokensSchema.partial();
export type TokenOverrides = Partial<DesignTokens>;

const builtIn = (contexts: readonly [string, ...string[]]) =>
  z.strictObject({
    default: z.enum(contexts),
    contexts: z.record(z.enum(contexts), TokenOverridesSchema),
  });
export const ModifiersSchema = z.strictObject({
  brand: z
    .strictObject({
      default: TokenNameSchema,
      contexts: z.record(TokenNameSchema, TokenOverridesSchema).refine(
        (contexts) => {
          const count = Object.keys(contexts).length;
          return count >= 1 && count <= MAX_BRANDS;
        },
        { message: `A brand modifier holds 1 to ${MAX_BRANDS} brands.`, abort: true },
      ),
    })
    // Resolution reads the default, so a default that names no brand stops the parse here.
    .refine((brand) => Object.hasOwn(brand.contexts, brand.default), {
      message: 'The default brand is one of the brands.',
      path: ['default'],
      abort: true,
    })
    .optional(),
  theme: builtIn(MODIFIER_CONTEXTS.theme).optional(),
  contrast: builtIn(MODIFIER_CONTEXTS.contrast).optional(),
  density: builtIn(MODIFIER_CONTEXTS.density).optional(),
  motion: builtIn(MODIFIER_CONTEXTS.motion).optional(),
});
export type Modifier = { default: string; contexts: Record<string, TokenOverrides> };
export type Modifiers = Partial<Record<ModifierName, Modifier>>;
/** A context for each modifier. A modifier left out takes its default. */
export type ModeSelection = Partial<Record<ModifierName, string>>;

/** One token with its group and full path, such as `color.brand.500`. */
export type FlatToken = { group: TokenGroup; path: string; token: DesignToken };

/** Every token of a tree with its path, group by group, in the order the file holds them. */
export function flattenTokens(tokens: Partial<DesignTokens>): FlatToken[] {
  const out: FlatToken[] = [];
  for (const group of TokenGroupSchema.options) {
    const walk = (node: TokenTree<DesignToken>, path: string) => {
      for (const [name, child] of Object.entries(node))
        if (isTokenNode(child)) out.push({ group, path: `${path}.${name}`, token: child });
        else walk(child, `${path}.${name}`);
    };
    const tree = tokens[group] as TokenTree<DesignToken> | undefined;
    if (tree) walk(tree, group);
  }
  return out;
}

/**
 * The tree for tokens given by path, in the order given. The reverse of `flattenTokens`. A path
 * that runs through another token, or a token where a group already stands, throws a RangeError
 * that names it.
 */
export function nestTokens(entries: Iterable<{ path: string; token: DesignToken }>): DesignTokens {
  const tokens: DesignTokens = {
    color: {},
    type: {},
    spacing: {},
    radius: {},
    shadow: {},
    motion: {},
  };
  for (const { path, token } of entries) {
    const [group, ...names] = path.split('.');
    const last = names.pop();
    if (!TokenGroupSchema.safeParse(group).success || last === undefined)
      throw new RangeError(`${path} is not a token path.`);
    let node = tokens[group as TokenGroup] as TokenTree<DesignToken>;
    for (const name of names) {
      node[name] ??= {};
      const next = node[name];
      if (isTokenNode(next)) throw new RangeError(`${path} runs through the token ${name}.`);
      node = next;
    }
    if (Object.hasOwn(node, last)) throw new RangeError(`${path} is already taken.`);
    node[last] = token;
  }
  return tokens;
}

/**
 * Why a set of tokens does not resolve, with the token at fault. `field` is where the file holds the
 * fault, as keys from the design system's root.
 */
export type TokenProblem = { path: string; message: string; field: string[] };

/** Resolution refused: a cycle, a missing target, a `$type` that differs or a mode that adds. */
export class TokenResolutionError extends Error {
  readonly problem: TokenProblem;
  constructor(problem: TokenProblem) {
    super(problem.message);
    this.problem = problem;
  }
}

type Followed = { values: Map<string, Token>; chains: Map<string, string[]> };
type Refused = { problem: Omit<TokenProblem, 'field'> };

/**
 * Follows every reference to a token that holds its own value. A resolved reference takes its
 * target's value and keeps its own description. `chains` holds the paths each token passes
 * through, nearest first, so a literal has none.
 */
function follow(tokens: ReadonlyMap<string, DesignToken>, plain = false): Followed | Refused {
  const values = new Map<string, Token>();
  const chains = new Map<string, string[]>();
  for (const start of tokens.keys()) {
    const stack: string[] = [];
    let at = start;
    // Walk until a token that holds a value, or one already resolved.
    while (!values.has(at)) {
      const token = tokens.get(at) as DesignToken;
      if (plain || !isReferenceToken(token)) {
        values.set(at, token as Token);
        chains.set(at, []);
        break;
      }
      stack.push(at);
      const target = referencePath(token.$value as string);
      const found = tokens.get(target);
      if (!found)
        return {
          problem: { path: at, message: `${at} refers to ${target}, which is not a token.` },
        };
      if (found.$type !== token.$type)
        return {
          problem: {
            path: at,
            message: `${at} is a ${token.$type} token and cannot refer to ${target}, a ${found.$type} token.`,
          },
        };
      if (stack.includes(target))
        return {
          problem: {
            path: at,
            message:
              target === at
                ? `${at} refers to itself.`
                : `${at} refers to ${target}, and ${target} leads back to ${at}.`,
          },
        };
      at = target;
    }
    for (let index = stack.length - 1; index >= 0; index--) {
      const path = stack[index] as string;
      const target = stack[index + 1] ?? at;
      const own = tokens.get(path) as DesignToken;
      const value = values.get(target) as Token;
      values.set(path, {
        $type: value.$type,
        $value: value.$value,
        ...(own.$description ? { $description: own.$description } : {}),
      } as Token);
      chains.set(path, [target, ...(chains.get(target) ?? [])]);
    }
  }
  return { values, chains };
}

/**
 * What the resolver reads: the tokens of a design system and its modes. In schema 1 every value is
 * its own, braces included, since 0.3.0 wrote braces as plain text.
 */
export type TokenSource = { tokens: DesignTokens; modifiers?: Modifiers; schema?: 1 | 2 };

const declared = (source: TokenSource) =>
  ModifierNameSchema.options.flatMap((name) => {
    const modifier = source.modifiers?.[name];
    return modifier ? [{ name, modifier }] : [];
  });

/** The contexts a selection picks, in the order they apply. */
function picked(source: TokenSource, selection: ModeSelection) {
  return declared(source).map(({ name, modifier }) => {
    const context = selection[name] ?? modifier.default;
    if (!Object.hasOwn(modifier.contexts, context))
      throw new RangeError(`The ${name} modifier has no context named ${context}.`);
    return { name, context, overrides: modifier.contexts[context] as TokenOverrides };
  });
}

/**
 * Where one context's value cannot stand: a path the base lacks or a `$type` that differs. A value
 * a context sets keeps the base token's description unless it states its own.
 */
function overlay(
  tokens: Map<string, DesignToken>,
  name: ModifierName,
  context: string,
  overrides: TokenOverrides,
): TokenProblem | null {
  for (const { path, token } of flattenTokens(overrides)) {
    const base = tokens.get(path);
    const field = ['modifiers', name, 'contexts', context, ...path.split('.')];
    if (!base)
      return { path, field, message: `${name} ${context} sets ${path}, which is not a token.` };
    if (base.$type !== token.$type)
      return {
        path,
        field,
        message: `${name} ${context} sets ${path} as a ${token.$type} token, and it is a ${base.$type} token.`,
      };
    tokens.set(
      path,
      token.$description || !base.$description
        ? token
        : { ...token, $description: base.$description },
    );
  }
  return null;
}

/** The tokens a selection sees: the base, with each picked context laid over it in order. */
function layered(source: TokenSource, selection: ModeSelection): Map<string, DesignToken> {
  const tokens = new Map(flattenTokens(source.tokens).map(({ path, token }) => [path, token]));
  for (const { name, context, overrides } of picked(source, selection)) {
    const problem = overlay(tokens, name, context, overrides);
    if (problem) throw new TokenResolutionError(problem);
  }
  return tokens;
}

function followed(source: TokenSource, selection: ModeSelection) {
  const tokens = layered(source, selection);
  const result = follow(tokens, source.schema === 1);
  if ('problem' in result)
    throw new TokenResolutionError({
      ...result.problem,
      field: source.modifiers
        ? ['modifiers']
        : ['tokens', ...result.problem.path.split('.'), '$value'],
    });
  return { tokens, ...result };
}

/** Every combination of contexts, the defaults first. */
function selections(source: TokenSource): ModeSelection[] {
  let out: ModeSelection[] = [{}];
  for (const { name, modifier } of declared(source)) {
    const others = Object.keys(modifier.contexts).filter((context) => context !== modifier.default);
    out = out.flatMap((selection) => [
      selection,
      ...others.map((context) => ({ ...selection, [name]: context })),
    ]);
  }
  return out;
}

/** A selection in words, such as `theme dark and contrast high`. */
export function modeName(selection: ModeSelection): string {
  const parts = ModifierNameSchema.options.flatMap((name) =>
    selection[name] ? [`${name} ${selection[name]}`] : [],
  );
  return parts.length === 0
    ? 'the default modes'
    : parts.length === 1
      ? (parts[0] as string)
      : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
}

/**
 * The first reason the tokens do not resolve, or null. The base resolves on its own, every context
 * sets only tokens the base holds, with the same `$type`, and every combination of contexts
 * resolves.
 */
export function tokenProblem(source: TokenSource): TokenProblem | null {
  const base = new Map(flattenTokens(source.tokens).map(({ path, token }) => [path, token]));
  const own = follow(base, source.schema === 1);
  if ('problem' in own)
    return { ...own.problem, field: ['tokens', ...own.problem.path.split('.'), '$value'] };
  let refers = false;
  for (const { name, modifier } of declared(source))
    for (const [context, overrides] of Object.entries(modifier.contexts)) {
      const problem = overlay(new Map(base), name, context, overrides);
      if (problem) return problem;
      refers ||= flattenTokens(overrides).some(({ token }) => isReferenceToken(token));
    }
  // A context that sets only plain values removes references and adds none, so it cannot break
  // what the base resolves. Only a context that refers needs every combination followed.
  if (!refers) return null;
  for (const selection of selections(source)) {
    const result = follow(layered(source, selection), source.schema === 1);
    if ('problem' in result)
      return {
        path: result.problem.path,
        message: `With ${modeName(selection)}, ${result.problem.message}`,
        field: ['modifiers'],
      };
  }
  return null;
}

/**
 * Plain values by path for one combination of modes, every reference followed. A modifier the
 * selection leaves out takes its default, and one the system lacks is ignored. A cycle, a missing
 * target or a `$type` that differs throws a TokenResolutionError naming the token, and a context a
 * modifier lacks throws a RangeError. A parsed design system always resolves, since its schema runs
 * the same checks.
 */
export function resolveTokens(source: TokenSource, selection: ModeSelection = {}): TokenSet {
  const { tokens, values } = followed(source, selection);
  const set: TokenSet = { color: {}, type: {}, spacing: {}, radius: {}, shadow: {}, motion: {} };
  for (const path of tokens.keys()) {
    const dot = path.indexOf('.');
    (set[path.slice(0, dot) as TokenGroup] as Record<string, Token>)[path.slice(dot + 1)] =
      values.get(path) as Token;
  }
  return set;
}

/**
 * The values of the default modes, then of each other context with every other modifier at its
 * default. Its `selection` names only the context that differs. The brief lists a token's value in
 * each of them.
 */
export function tokenSetsByMode(
  source: TokenSource,
): { selection: ModeSelection; tokens: TokenSet }[] {
  return [
    {},
    ...declared(source).flatMap(({ name, modifier }) =>
      Object.keys(modifier.contexts)
        .filter((context) => context !== modifier.default)
        .map((context): ModeSelection => ({ [name]: context })),
    ),
  ].map((selection) => ({ selection, tokens: resolveTokens(source, selection) }));
}

/**
 * Every value the file writes, one set for the base tokens and one for each context, each holding
 * only the tokens that state a value of their own. Any combination of modes resolves every token to
 * one of these, so a value in none of them is in no mode. A value reached through a reference
 * stands under the token that writes it.
 */
export function tokenLiterals(source: TokenSource): TokenSet[] {
  const own = (tokens: Partial<DesignTokens>) => {
    const set: TokenSet = { color: {}, type: {}, spacing: {}, radius: {}, shadow: {}, motion: {} };
    for (const { group, path, token } of flattenTokens(tokens))
      if (source.schema === 1 || !isReferenceToken(token))
        (set[group] as Record<string, Token>)[path.slice(group.length + 1)] = token as Token;
    return set;
  };
  return [
    own(source.tokens),
    ...declared(source).flatMap(({ modifier }) => Object.values(modifier.contexts).map(own)),
  ];
}

/**
 * primitive: holds its own value. semantic: refers to a primitive. component: refers to a
 * semantic or component token. A small project can stop at two tiers.
 */
export type TokenTier = 'primitive' | 'semantic' | 'component';
/** A token's tier and the paths its value passes through, nearest first. */
export type TokenTierView = { path: string; tier: TokenTier; chain: string[] };

/**
 * Each token's tier and reference chain for one combination of modes, in file order. A context
 * that swaps a reference for a plain value changes the tier it shows. Throws as `resolveTokens`
 * does.
 */
export function tokenTiers(source: TokenSource, selection: ModeSelection = {}): TokenTierView[] {
  const { tokens, chains } = followed(source, selection);
  return [...tokens.keys()].map((path) => {
    const chain = chains.get(path) ?? [];
    return {
      path,
      tier: chain.length === 0 ? 'primitive' : chain.length === 1 ? 'semantic' : 'component',
      chain,
    };
  });
}
