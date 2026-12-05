import {
  canonicalJson,
  type DesignToken,
  type DesignTokens,
  type FlatToken,
  flattenTokens,
  GROUP_TYPES,
  groupTokenSchema,
  isReference,
  MAX_BRANDS,
  MAX_GROUP_TOKENS,
  MAX_TOKEN_DEPTH,
  MODIFIER_CONTEXTS,
  type ModeSelection,
  type ModifierName,
  ModifierNameSchema,
  type Modifiers,
  modeName,
  nestTokens,
  referencePath,
  resolveTokens,
  type Token,
  type TokenGroup,
  TokenGroupSchema,
  TokenNameSchema,
  type TokenOverrides,
  type TokenProblem,
  TokenResolutionError,
  type TokenSource,
  type TokenType,
  tokenProblem,
} from '@crewkite/contracts';

// What every format shares. A reader turns its file into found values, each named the way the file
// names it, and `Reading.build` turns those into a TokenSource: it places each value under a
// group, follows the file's references, lays each mode over the base and drops what does not
// resolve. Every value it cannot keep is a note with the reason, so nothing is dropped silently.

export type Note = { path: string; reason: string };
export type FormatFile = { path: string; text: string };
export type FormatRead = { source: TokenSource; skipped: Note[]; repaired: Note[] };

/** A file a reader cannot read at all. The message is the sentence the person sees. */
export class FormatRefusal extends Error {}

/** A value as a reader found it: a token, a reference by the file's own key, or why not. */
export type Value =
  | { token: Token; $description?: string }
  | { ref: string; $type?: TokenType; $description?: string }
  | { reason: string };

export type Found = {
  /** What a reference in the file names to reach this value. */
  key: string;
  /** Where the file holds it, for a note. */
  at: string;
  /** Names below `group`, or the file's whole path when it names no group. */
  names: string[];
  /** The group, when the format states it, such as a CSS prefix. */
  group?: TokenGroup;
  /** The group the format's own type suggests when the path starts with none of the six. */
  hint?: TokenGroup;
  value: Value;
};

/**
 * One context of a mode. `whole` says the file holds every token as this context sees it, as a
 * Figma mode does, so only values that differ from the base are kept.
 */
export type Layer = { modifier: string; context: string; at: string; found: Found[]; whole?: true };

/** The six group names, for a path a reader has to place. */
export const GROUPS = new Set<string>(TokenGroupSchema.options);
/** Text a JSON format holds as a reference: a token path in braces. */
export const isReferenceText = (value: unknown): value is string =>
  typeof value === 'string' && /^\{[^{}]+\}$/.test(value.trim());
const TOKEN_OF = Object.fromEntries(
  TokenGroupSchema.options.map((group) => [group, groupTokenSchema(group)]),
) as Record<TokenGroup, ReturnType<typeof groupTokenSchema>>;
const SPACING_WORDS = /space|spacing|gap|gutter|inset|padding|margin|sizing|size/i;
const RADIUS_WORDS = /radius|radii|rounded|corner/i;
const TYPE_WORDS = /font|text|type|typography|leading|line-?height|letter/i;

/** The group a value takes when its path starts with none of the six, by its type and words. */
function groupByType(type: TokenType, names: readonly string[]): TokenGroup | undefined {
  const words = names.join('.');
  switch (type) {
    case 'color':
      return 'color';
    case 'shadow':
      return 'shadow';
    case 'duration':
    case 'cubicBezier':
      return 'motion';
    case 'fontFamily':
    case 'fontWeight':
      return 'type';
    case 'number':
      return TYPE_WORDS.test(words) ? 'type' : undefined;
    case 'dimension':
      return RADIUS_WORDS.test(words)
        ? 'radius'
        : TYPE_WORDS.test(words)
          ? 'type'
          : SPACING_WORDS.test(words)
            ? 'spacing'
            : undefined;
  }
}

type Placed = { index: number; key: string; at: string; path: string; token: DesignToken };
const typeOf = (token: DesignToken) => token.$type as TokenType;
const sameValue = (left: DesignToken, right: DesignToken) =>
  canonicalJson({ $type: left.$type, $value: left.$value }) ===
  canonicalJson({ $type: right.$type, $value: right.$value });

export class Reading {
  readonly skipped: Note[] = [];
  readonly repaired: Note[] = [];
  private readonly placedBy = new Set<string>();
  /** Every key the base names, kept or not, so a note can say which references point nowhere. */
  private readonly known = new Set<string>();

  skip(at: string, reason: string) {
    this.skipped.push({ path: at, reason });
  }

  repair(at: string, reason: string) {
    this.repaired.push({ path: at, reason });
  }

  /**
   * The TokenSource for the base and the layers. A modifier without a stated default takes, for a
   * whole layer, the first context that changes nothing, else light, default, comfortable or full,
   * or the first brand.
   */
  build(
    base: readonly Found[],
    layers: readonly Layer[] = [],
    defaults: Partial<Record<string, string>> = {},
  ): FormatRead {
    for (const item of base) this.known.add(item.key);
    const placed = this.resolve(base, null);
    const tokens = new Map(placed.map((item) => [item.path, item]));
    const byKey = new Map(placed.map((item) => [item.key, item]));
    const contexts = new Map<ModifierName, Map<string, Map<string, DesignToken>>>();
    const whole = new Set<ModifierName>();
    for (const layer of layers) {
      const name = layer.modifier as ModifierName;
      if (!ModifierNameSchema.safeParse(name).success) {
        this.skip(
          layer.at,
          `${layer.modifier} is not a mode CrewKite reads. Modes are brand, theme, contrast, density and motion.`,
        );
        continue;
      }
      const builtIn = name === 'brand' ? undefined : (MODIFIER_CONTEXTS[name] as readonly string[]);
      if (
        builtIn
          ? !builtIn.includes(layer.context)
          : !TokenNameSchema.safeParse(layer.context).success
      ) {
        this.skip(
          layer.at,
          builtIn
            ? `${name} has the contexts ${builtIn.join(' and ')}, and ${layer.context} is not one.`
            : `${layer.context} is not a brand name: letters, digits, - and _.`,
        );
        continue;
      }
      const values = contexts.get(name) ?? new Map<string, Map<string, DesignToken>>();
      contexts.set(name, values);
      if (layer.whole) whole.add(name);
      const overrides = values.get(layer.context) ?? new Map<string, DesignToken>();
      values.set(layer.context, overrides);
      for (const item of this.resolve(layer.found, byKey)) {
        const at = `${layer.at}: ${item.at}`;
        const own = tokens.get(item.path);
        if (!own) {
          this.skip(at, `sets ${item.path}, which the base does not hold.`);
          continue;
        }
        if (own.token.$type !== item.token.$type) {
          this.skip(
            at,
            `sets ${item.path} as a ${item.token.$type} token, and it is a ${own.token.$type} token.`,
          );
          continue;
        }
        if (layer.whole && sameValue(own.token, item.token)) continue;
        const { $description, ...rest } = item.token;
        overrides.set(
          item.path,
          layer.whole && $description === own.token.$description
            ? (rest as DesignToken)
            : item.token,
        );
      }
    }

    const modifiers: Partial<Record<ModifierName, Map<string, Map<string, DesignToken>>>> = {};
    const chosen: Partial<Record<ModifierName, string>> = {};
    for (const name of ModifierNameSchema.options) {
      const values = contexts.get(name);
      if (!values) continue;
      if (name === 'brand') {
        for (const brand of [...values.keys()].slice(MAX_BRANDS)) {
          this.skip(`brand ${brand}`, `A design system holds at most ${MAX_BRANDS} brands.`);
          values.delete(brand);
        }
      } else
        for (const context of MODIFIER_CONTEXTS[name])
          if (!values.has(context)) values.set(context, new Map());
      const order =
        name === 'brand' ? [...values.keys()] : (MODIFIER_CONTEXTS[name] as readonly string[]);
      const stated = defaults[name];
      const quiet = whole.has(name)
        ? order.find((context) => values.get(context)?.size === 0)
        : undefined;
      chosen[name] = stated && values.has(stated) ? stated : (quiet ?? (order[0] as string));
      modifiers[name] = new Map(
        order.map((context) => [context, values.get(context) ?? new Map()]),
      );
    }

    // A value can still fail to resolve once modes lay over it, or loop through other values. A
    // pass follows the references of the base and then of every combination of modes, and drops
    // each token that fails as it finds it. A dropped token can leave a reference to it pointing
    // nowhere in a combination already passed, so the passes repeat until one finds nothing and
    // the contract agrees. Each pass costs a walk of every combination, so a file whose drops
    // reach back further than MAX_REPAIR_PASSES passes is refused.
    // Whether the drop removed anything. One that did not would find the same problem forever.
    const drop = (problem: TokenProblem) => {
      this.skip(problem.path, problem.message);
      const [where, name, , context] = problem.field;
      if (where === 'modifiers' && name && context !== undefined)
        return modifiers[name as ModifierName]?.get(context)?.delete(problem.path) ?? false;
      let removed = tokens.delete(problem.path);
      for (const values of Object.values(modifiers))
        for (const overrides of values.values())
          removed = overrides.delete(problem.path) || removed;
      return removed;
    };
    // The values a combination lays over the base, last first, or none for the base alone.
    const picked = (selection: ModeSelection | null) =>
      (selection ? ModifierNameSchema.options : [])
        .flatMap((name) => {
          const context = selection?.[name] ?? chosen[name];
          const values = context === undefined ? undefined : modifiers[name]?.get(context);
          return values ? [values] : [];
        })
        .reverse();
    const modes = ModifierNameSchema.options.flatMap((name) => {
      const values = modifiers[name];
      return values ? [{ name, contexts: [...values.keys()] }] : [];
    });
    for (let pass = 0; pass < MAX_REPAIR_PASSES; pass++) {
      let dropped = false;
      const references = [...tokens.values()]
        .filter(({ token }) => isReference(token.$value))
        .map(({ path }) => path);
      for (const selection of [null, ...(modes.length > 0 ? combinations(modes, chosen) : [])]) {
        const layers = picked(selection);
        const lookup = (path: string) =>
          layers.find((values) => values.has(path))?.get(path) ??
          (tokens.has(path) ? tokens.get(path)?.token : undefined);
        const starts = [
          ...references,
          ...layers.flatMap((values) =>
            [...values].filter(([, token]) => isReference(token.$value)).map(([path]) => path),
          ),
        ];
        for (let chain = failing(lookup, starts); chain; chain = failing(lookup, starts)) {
          const problem = failure(chain, selection);
          // The contract would always agree. If it did not, the check after the pass decides.
          if (!problem || !drop(problem)) break;
          dropped = true;
        }
      }
      if (dropped) continue;
      const source = assemble(tokens, modifiers, chosen);
      const last = tokenProblem(source);
      if (!last) return { source, skipped: this.skipped, repaired: this.repaired };
      drop(last);
    }
    throw new FormatRefusal(
      `Dropping the values that do not resolve takes more than ${MAX_REPAIR_PASSES} passes, so the file is not read.`,
    );
  }

  /**
   * Places found values and follows their references. `targets` holds what a reference may name:
   * the base for a mode's values, or null for the base itself.
   */
  private resolve(found: readonly Found[], targets: Map<string, Placed> | null): Placed[] {
    const out: Placed[] = [];
    const own = new Map<string, Placed>();
    const taken = new Map<string, string>();
    const prefixes = new Set<string>();
    const counts = new Map<TokenGroup, number>();
    const keys = new Set<string>();
    let waiting: { item: Found; index: number }[] = [];

    const add = (item: Found, index: number, token: DesignToken) => {
      const place = this.place(item, typeOf(token));
      if ('reason' in place) return this.skip(item.at, place.reason);
      const group = place.path.slice(0, place.path.indexOf('.')) as TokenGroup;
      const parsed = TOKEN_OF[group].safeParse(token);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const where = issue?.path.length ? ` (${issue.path.join('.')})` : '';
        return this.skip(
          item.at,
          `${(issue?.message ?? 'Not a token').replace(/\.$/, '')}${where}.`,
        );
      }
      const clash = taken.get(place.path);
      if (clash) return this.skip(item.at, `is ${place.path} again, which ${clash} already set.`);
      const parts = place.path.split('.');
      const through = parts
        .slice(1, -1)
        .find((_, at) => taken.has(parts.slice(0, at + 2).join('.')));
      if (through !== undefined || prefixes.has(place.path))
        return this.skip(item.at, `${place.path} cannot be a token and a group at once.`);
      if (targets === null) {
        const count = counts.get(group) ?? 0;
        if (count >= MAX_GROUP_TOKENS)
          return this.skip(item.at, `${group} holds at most ${MAX_GROUP_TOKENS} tokens.`);
        counts.set(group, count + 1);
      }
      taken.set(place.path, item.at);
      for (let end = 2; end < parts.length; end++) prefixes.add(parts.slice(0, end).join('.'));
      const entry = {
        index,
        key: item.key,
        at: item.at,
        path: place.path,
        token: parsed.data as DesignToken,
      };
      out.push(entry);
      own.set(item.key, entry);
    };

    for (const [index, item] of found.entries()) {
      const value = item.value;
      if (keys.has(item.key)) this.skip(item.at, 'is set twice. The first is kept.');
      else if ('reason' in value) this.skip(item.at, value.reason);
      else if ('token' in value)
        add(item, index, {
          ...value.token,
          ...(value.$description ? { $description: value.$description } : {}),
        } as DesignToken);
      else waiting.push({ item, index });
      keys.add(item.key);
    }

    for (let progress = true; progress && waiting.length > 0; ) {
      progress = false;
      waiting = waiting.filter(({ item, index }) => {
        const value = item.value as Extract<Value, { ref: string }>;
        const target = (targets ?? own).get(value.ref);
        if (!target) return true;
        progress = true;
        const type = value.$type ?? typeOf(target.token);
        if (type !== target.token.$type)
          this.skip(
            item.at,
            `refers to ${target.path}, a ${target.token.$type} token, and is a ${type} token.`,
          );
        else
          add(item, index, {
            $type: type,
            $value: `{${target.path}}`,
            ...(value.$description ? { $description: value.$description } : {}),
          } as DesignToken);
        return false;
      });
    }
    for (const { item } of waiting) {
      const ref = (item.value as Extract<Value, { ref: string }>).ref;
      this.skip(
        item.at,
        this.known.has(ref) || keys.has(ref)
          ? `refers to ${ref}, which leads to no value CrewKite kept.`
          : `refers to ${ref}, which the file does not hold.`,
      );
    }
    return out.sort((left, right) => left.index - right.index);
  }

  /** The token path a found value takes, or why it has none. */
  private place(item: Found, type: TokenType): { path: string } | { reason: string } {
    let group = item.group;
    let names = item.names;
    if (!group) {
      const first = names[0] ?? '';
      if (GROUPS.has(first)) {
        group = first as TokenGroup;
        names = names.slice(1);
      } else {
        group = item.hint ?? groupByType(type, names);
        if (!group)
          return {
            reason: `is a ${type} value whose path names no group. Put it under color, type, spacing, radius, shadow or motion.`,
          };
        if (!this.placedBy.has(`${first}\n${group}`)) {
          this.placedBy.add(`${first}\n${group}`);
          this.repair(first || item.at, `Tokens under ${first} go under ${group}, by their type.`);
        }
      }
    }
    if (names.length === 0) return { reason: `names the group ${group} and no token in it.` };
    if (names.length > MAX_TOKEN_DEPTH)
      return { reason: `nests more than ${MAX_TOKEN_DEPTH} names below ${group}.` };
    const bad = names.find((name) => !TokenNameSchema.safeParse(name).success);
    if (bad !== undefined)
      return {
        reason: `has the name ${JSON.stringify(bad.slice(0, 64))}. A name has letters, digits, - and _, and starts with a letter or digit.`,
      };
    const fits = GROUP_TYPES[group] as readonly TokenType[];
    if (!fits.includes(type))
      return { reason: `is a ${type} value, and ${group} holds ${fits.join(', ')} tokens.` };
    return { path: [group, ...names].join('.') };
  }
}

function assemble(
  tokens: Map<string, Placed>,
  modifiers: Partial<Record<ModifierName, Map<string, Map<string, DesignToken>>>>,
  chosen: Partial<Record<ModifierName, string>>,
): TokenSource {
  const source: TokenSource = {
    tokens: nestTokens([...tokens.values()].map(({ path, token }) => ({ path, token }))),
  };
  const out: Modifiers = {};
  for (const name of ModifierNameSchema.options) {
    const values = modifiers[name];
    if (!values) continue;
    out[name] = {
      default: chosen[name] as string,
      contexts: Object.fromEntries(
        [...values].map(([context, overrides]) => [context, overridesOf(overrides)]),
      ),
    };
  }
  if (Object.keys(out).length > 0) source.modifiers = out;
  return source;
}

/** The most passes a read makes over its values to drop the ones that do not resolve. */
const MAX_REPAIR_PASSES = 32;

/** Every combination of contexts, the defaults first, as the contract checks them. */
function combinations(
  modes: readonly { name: ModifierName; contexts: readonly string[] }[],
  chosen: Partial<Record<ModifierName, string>>,
): ModeSelection[] {
  let out: ModeSelection[] = [{}];
  for (const { name, contexts } of modes) {
    const others = contexts.filter((context) => context !== chosen[name]);
    out = out.flatMap((selection) => [
      selection,
      ...others.map((context) => ({ ...selection, [name]: context })),
    ]);
  }
  return out;
}

/**
 * The tokens of the first reference chain from `starts` that fails: a missing target, another
 * `$type` or a loop, the checks the contract's resolution makes. Undefined when every chain
 * reaches a value. Following references alone is cheap, and the contract then words the note
 * from the chain's few tokens.
 */
function failing(
  lookup: (path: string) => DesignToken | undefined,
  starts: readonly string[],
): Map<string, DesignToken> | undefined {
  const reached = new Set<string>();
  for (const start of starts) {
    const chain = new Map<string, DesignToken>();
    for (let at = start, token = lookup(at); token && !reached.has(at); ) {
      if (!isReference(token.$value)) break;
      chain.set(at, token);
      const target = referencePath(token.$value as string);
      const next = lookup(target);
      if (!next || next.$type !== token.$type || chain.has(target)) {
        if (next && !chain.has(target)) chain.set(target, next);
        return chain;
      }
      at = target;
      token = next;
    }
    for (const path of chain.keys()) reached.add(path);
  }
  return undefined;
}

/**
 * The first token of a view that fails to resolve, with its note as the contract words it. A
 * null selection is the base alone. A combination's note says which modes it is.
 */
function failure(
  view: ReadonlyMap<string, DesignToken>,
  selection: ModeSelection | null,
): TokenProblem | null {
  try {
    resolveTokens({ tokens: nestTokens([...view].map(([path, token]) => ({ path, token }))) });
    return null;
  } catch (error) {
    if (!(error instanceof TokenResolutionError)) throw error;
    const { problem } = error;
    return selection
      ? {
          ...problem,
          message: `With ${modeName(selection)}, ${problem.message}`,
          field: ['modifiers'],
        }
      : problem;
  }
}

/** The tree a context holds, without the groups it leaves empty. */
function overridesOf(values: Map<string, DesignToken>): TokenOverrides {
  const tree: Partial<DesignTokens> = nestTokens(
    [...values].map(([path, token]) => ({ path, token })),
  );
  for (const group of TokenGroupSchema.options)
    if (Object.keys(tree[group] ?? {}).length === 0) delete tree[group];
  return tree;
}

// What every writer shares.

/** Each modifier's contexts in order, with the values each sets. */
export function contextsOf(source: TokenSource) {
  return ModifierNameSchema.options.flatMap((name) => {
    const modifier = source.modifiers?.[name];
    return modifier
      ? Object.entries(modifier.contexts).map(([context, overrides]) => ({
          name,
          context,
          isDefault: context === modifier.default,
          overrides: flattenTokens(overrides),
        }))
      : [];
  });
}

/** Where a JSON format states, on its base file's root, the defaults its files cannot show. */
const DEFAULTS_KEY = 'com.crewkite.defaults';

/**
 * The defaults a reader cannot tell from the files alone: every brand modifier's, and a built-in
 * modifier's when it is not the first context, such as a dark theme by default.
 */
function statedDefaults(source: TokenSource): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const name of ModifierNameSchema.options) {
    const modifier = source.modifiers?.[name];
    if (modifier && (name === 'brand' || modifier.default !== MODIFIER_CONTEXTS[name][0]))
      out[name] = modifier.default;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** A base file's root with the defaults it states, when there are any. */
export const withDefaults = (root: Record<string, unknown>, source: TokenSource) => {
  const defaults = statedDefaults(source);
  return defaults ? { ...root, $extensions: { [DEFAULTS_KEY]: defaults } } : root;
};

/** The defaults a base file's root states. Reading.build keeps only those that name a context. */
export function defaultsOf(root: Record<string, unknown>): Record<string, string> {
  const extensions = root.$extensions;
  const stated = isObject(extensions) ? extensions[DEFAULTS_KEY] : undefined;
  if (!isObject(stated)) return {};
  return Object.fromEntries(
    Object.entries(stated).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

/** Each modifier's contexts with its default first, for a format that takes the first as default. */
export function defaultFirst(source: TokenSource) {
  const contexts = contextsOf(source);
  return contexts
    .filter((entry) => entry.isDefault)
    .flatMap((first) => [
      first,
      ...contexts.filter((entry) => entry.name === first.name && !entry.isDefault),
    ]);
}

/** Every token as one combination of modes sees it, references kept, in the base's order. */
export function layered(source: TokenSource, selection: ModeSelection): FlatToken[] {
  const tokens = new Map(flattenTokens(source.tokens).map((flat) => [flat.path, flat]));
  for (const name of ModifierNameSchema.options) {
    const modifier = source.modifiers?.[name];
    if (!modifier) continue;
    for (const flat of flattenTokens(
      modifier.contexts[selection[name] ?? modifier.default] ?? {},
    )) {
      const base = tokens.get(flat.path);
      if (!base) continue;
      tokens.set(flat.path, {
        ...flat,
        token:
          flat.token.$description || !base.token.$description
            ? flat.token
            : { ...flat.token, $description: base.token.$description },
      });
    }
  }
  return [...tokens.values()];
}

/**
 * Every token as one combination of modes sees it, each with its plain value and, for a
 * reference, the token it names. A writer whose format has no references writes the value and
 * names the token in a comment.
 */
export function resolvedOf(source: TokenSource, selection: ModeSelection = {}) {
  const values = resolveTokens(source, selection);
  return layered(source, selection).map(({ group, path, token }) => ({
    group,
    path,
    token: (values[group] as Record<string, Token>)[path.slice(group.length + 1)] as Token,
    description: token.$description,
    refers: isReference(token.$value) ? referencePath(token.$value as string) : undefined,
  }));
}

/**
 * The contexts that change a value, each as its own selection, after the defaults. `path` is
 * `<modifier>-<context>`, for `uniqueNames`, since two brands can differ only in case.
 */
export function modeSelections(source: TokenSource) {
  return contextsOf(source)
    .filter((context) => !context.isDefault && context.overrides.length > 0)
    .map(({ name, context }) => ({
      name,
      context,
      path: `${name}-${context}`,
      selection: { [name]: context } as ModeSelection,
    }));
}

/**
 * Items whose names differ once a format writes them. The first token to take a name keeps it,
 * and `clashes` says which tokens lost theirs, so a writer can say so in the file. `same` gives
 * the form two names share when the language reads them as one. Case is folded for every format,
 * so the files also work on a file system that ignores it.
 */
export function uniqueNames<T extends { path: string }>(
  items: readonly T[],
  name: (path: string) => string,
  same: (name: string) => string = (written) => written.toLowerCase(),
): { kept: (T & { name: string })[]; clashes: string[] } {
  const seen = new Map<string, string>();
  const kept: (T & { name: string })[] = [];
  const clashes: string[] = [];
  for (const item of items) {
    const written = name(item.path);
    const first = seen.get(same(written));
    if (first) clashes.push(`${item.path} is left out: ${first} has the same name, ${written}.`);
    else {
      seen.set(same(written), item.path);
      kept.push({ ...item, name: written });
    }
  }
  return { kept, clashes };
}

/**
 * The tokens a file leaves out, each with its note. `refused` gives the note for a value the file
 * cannot hold, naming the token as `name`. A reference is left out when its target is, or when
 * the file does not hold the target at all, since a name the file never declares breaks the file.
 * `held` is the rest. `noteOf` answers for any token, and for a mode's value it names the mode.
 * It is undefined for a token the file holds.
 */
export function leftOutOf<T extends FlatToken>(
  tokens: readonly T[],
  refused: (item: FlatToken, name: string) => string | undefined,
) {
  const held = new Set(tokens.map((item) => item.path));
  const left = new Map<string, string>();
  const noteOf = (item: FlatToken, mode?: string): string | undefined => {
    const name = mode ? `${item.path} in ${mode}` : item.path;
    if (!isReference(item.token.$value)) return refused(item, name);
    const target = referencePath(item.token.$value as string);
    return held.has(target) && !left.has(target)
      ? undefined
      : `${name} is left out: it refers to ${target}, which is left out.`;
  };
  for (const item of tokens) {
    const note = isReference(item.token.$value) ? undefined : refused(item, item.path);
    if (note) left.set(item.path, note);
  }
  // Each pass settles one more link of every chain, so the passes end within one per token.
  const references = tokens.filter((item) => isReference(item.token.$value));
  for (let changed = true; changed; ) {
    changed = false;
    for (const item of references) {
      const note = left.has(item.path) ? undefined : noteOf(item);
      if (note) {
        left.set(item.path, note);
        changed = true;
      }
    }
  }
  return { left, noteOf, held: tokens.filter((item) => !left.has(item.path)) };
}

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A description a file may carry: one line of at most 500 characters. Longer text is cut. */
export function descriptionOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/\s+/g, ' ').trim();
  return text !== '' && text.isWellFormed() ? text.slice(0, 500) : undefined;
}

/** File text quoted in a note or a refusal: one line the contract accepts, cut to `max`. */
export const oneLine = (text: string, max: number) =>
  text
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .replace(/\p{Cs}$/u, '') || '(no name)';

/** The base name of a file without its folders and the extensions given. */
export function stem(path: string, ...extensions: string[]): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const found = extensions.find((extension) => name.toLowerCase().endsWith(extension));
  return found ? name.slice(0, -found.length) : name;
}

/** The first line of a file written for code, which nobody should edit by hand. */
export const GENERATED =
  "// Design tokens from the project's design system. Change the design system and export again. Edits here are lost.";

/** JSON as the formats write it: two spaces, a newline at the end. */
export const jsonText = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
