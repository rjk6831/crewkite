import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonicalDesignSystem, DesignSystemSchema } from './design-system.ts';
import {
  modeName,
  resolveTokens,
  TokenResolutionError,
  tokenLiterals,
  tokenSetsByMode,
  tokenTiers,
} from './design-tokens.ts';
import { hashCanonical } from './hash.ts';

const px = (value: number) => ({ $type: 'dimension', $value: { value, unit: 'px' } });
const empty = { color: {}, type: {}, spacing: {}, radius: {}, shadow: {}, motion: {} };
const system = (tokens: object, schema = 2) => ({
  schema,
  tokens: { ...empty, ...tokens },
  components: [],
  rules: [],
});

// Claim: a file 0.3.0 saved reads exactly as it was, a value in braces included, since 0.3.0 wrote
// braces as plain text. The schema number says which app can read a file. A file that needs
// references, nested groups or modes says 2, which 0.3.0 refuses there.
test('a schema 1 file reads unchanged, and only a file that needs schema 2 says so', () => {
  const saved = {
    schema: 1,
    tokens: {
      color: { accent: { $type: 'color', $value: '#2f6feb', $description: 'Links.' } },
      type: {
        ui: { $type: 'fontFamily', $value: ['Inter', 'sans-serif'] },
        bold: { $type: 'fontWeight', $value: 600 },
        leading: { $type: 'number', $value: 1.4 },
      },
      spacing: { '4': px(16) },
      radius: { md: { $type: 'dimension', $value: { value: 0.5, unit: 'rem' } } },
      shadow: {
        raised: {
          $type: 'shadow',
          $value: {
            color: '#0003',
            offsetX: { value: 0, unit: 'px' },
            offsetY: { value: 2, unit: 'px' },
            blur: { value: 8, unit: 'px' },
            spread: { value: 0, unit: 'px' },
          },
        },
      },
      motion: {
        fast: { $type: 'duration', $value: { value: 120, unit: 'ms' } },
        ease: { $type: 'cubicBezier', $value: [0.2, 0, 0, 1] },
      },
    },
    components: [{ id: 'button', name: 'Button', do: ['One per view.'], dont: [], example: 'x' }],
    rules: [{ id: 'tokens', text: 'Use the tokens.', do: [], dont: [], example: 'var(--x)' }],
  };
  const read = DesignSystemSchema.parse(JSON.parse(JSON.stringify(saved)));
  assert.equal(JSON.stringify(read), JSON.stringify(saved));
  assert.equal(hashCanonical(read), hashCanonical(saved));
  assert.equal(canonicalDesignSystem({ ...read, schema: 2 as const }).schema, 1);

  const reference = { color: { brand: { $type: 'color', $value: '{color.accent}' } } };
  const nested = { color: { brand: { '500': { $type: 'color', $value: '#2f6feb' } } } };
  const issue = (value: unknown) => {
    const parsed = DesignSystemSchema.safeParse(value);
    return parsed.success
      ? null
      : [parsed.error.issues[0]?.path.join('.'), parsed.error.issues[0]?.message];
  };
  const refusal = ['schema', 'Schema 1 holds no nested groups or modes. Save it as schema 2.'];
  const braces = { color: { ...saved.tokens.color, ...reference.color } };
  const plain = DesignSystemSchema.parse(system(braces, 1));
  assert.equal(resolveTokens(plain).color.brand?.$value, '{color.accent}');
  assert.equal(canonicalDesignSystem(plain).schema, 1);
  const referring = DesignSystemSchema.parse(system(braces));
  assert.equal(resolveTokens(referring).color.brand?.$value, '#2f6feb');
  assert.equal(canonicalDesignSystem(referring).schema, 2);
  assert.deepEqual(issue(system(nested, 1)), refusal);
  const dark = { default: 'light', contexts: { light: {}, dark: {} } };
  assert.deepEqual(issue({ ...system({}, 1), modifiers: { theme: dark } }), refusal);
  assert.equal(canonicalDesignSystem(DesignSystemSchema.parse(system(nested))).schema, 2);
  assert.deepEqual(issue({ ...saved, schema: 3 }), [
    'schema',
    'This file needs a newer CrewKite. This version reads design system schemas 1 and 2.',
  ]);
});

// Claim: a reference that cannot resolve is refused with the token that holds it, in the resolver
// and in the file's own schema, so no reader ever follows a loop or lands on nothing.
test('resolution refuses a cycle, a missing target and a type that differs, naming the token', () => {
  const cases: [string, object, string, string][] = [
    [
      'a token that refers to itself',
      { color: { loop: { $type: 'color', $value: '{color.loop}' } } },
      'color.loop',
      'color.loop refers to itself.',
    ],
    [
      'two tokens that refer to each other',
      {
        color: {
          a: { $type: 'color', $value: '{color.b}' },
          b: { $type: 'color', $value: '{color.a}' },
        },
      },
      'color.b',
      'color.b refers to color.a, and color.a leads back to color.b.',
    ],
    [
      'a target that is not a token',
      { color: { brand: { action: { $type: 'color', $value: '{color.brand.500}' } } } },
      'color.brand.action',
      'color.brand.action refers to color.brand.500, which is not a token.',
    ],
    [
      'a target of another type',
      {
        color: { accent: { $type: 'color', $value: '#2f6feb' } },
        spacing: { gap: { $type: 'dimension', $value: '{color.accent}' } },
      },
      'spacing.gap',
      'spacing.gap is a dimension token and cannot refer to color.accent, a color token.',
    ],
  ];
  for (const [name, tokens, path, message] of cases) {
    const value = system(tokens);
    assert.throws(
      () => resolveTokens(value as never),
      (error) =>
        error instanceof TokenResolutionError &&
        error.problem.path === path &&
        error.message === message,
      name,
    );
    const parsed = DesignSystemSchema.safeParse(value);
    assert.deepEqual(
      parsed.error?.issues.map((issue) => [issue.path.join('.'), issue.message]),
      [[`tokens.${path}.$value`, message]],
      name,
    );
  }
});

// Claim: a token's tier is what its references make it, never a stored label, and every reader
// gets the value at the end of the chain.
test('a literal is primitive, a reference to it is semantic, and anything deeper is a component', () => {
  const parsed = DesignSystemSchema.parse(
    system({
      color: {
        green: { '600': { $type: 'color', $value: '#33744a' } },
        action: { $type: 'color', $value: '{color.green.600}', $description: 'Primary actions.' },
        button: { fill: { $type: 'color', $value: '{color.action}' } },
      },
      spacing: { '4': px(16), gap: { $type: 'dimension', $value: '{spacing.4}' } },
    }),
  );
  assert.deepEqual(tokenTiers(parsed), [
    { path: 'color.green.600', tier: 'primitive', chain: [] },
    { path: 'color.action', tier: 'semantic', chain: ['color.green.600'] },
    { path: 'color.button.fill', tier: 'component', chain: ['color.action', 'color.green.600'] },
    { path: 'spacing.4', tier: 'primitive', chain: [] },
    { path: 'spacing.gap', tier: 'semantic', chain: ['spacing.4'] },
  ]);
  const resolved = resolveTokens(parsed);
  assert.deepEqual(resolved.color, {
    'green.600': { $type: 'color', $value: '#33744a' },
    action: { $type: 'color', $value: '#33744a', $description: 'Primary actions.' },
    'button.fill': { $type: 'color', $value: '#33744a' },
  });
  assert.deepEqual(resolved.spacing.gap, px(16));
});

// Claim: any combination of modes resolves to the values its contexts set, laid over the base in a
// fixed order, so a reference follows the value of the mode in force, and is always a value the file
// writes. A context that adds a token, or a combination that loops, is refused with the mode named.
test('a combination of modes takes the values its contexts set, and the later modifier wins', () => {
  const color = (value: string, description?: string) => ({
    $type: 'color',
    $value: value,
    ...(description ? { $description: description } : {}),
  });
  const modes = {
    brand: {
      default: 'acme',
      contexts: {
        acme: {},
        beta: { color: { accent: color('#7c3aed'), surface: color('#fff8f0') } },
      },
    },
    theme: {
      default: 'light',
      contexts: { light: {}, dark: { color: { surface: color('{color.gray.900}') } } },
    },
    contrast: {
      default: 'default',
      contexts: { default: {}, high: { color: { text: color('#000000') } } },
    },
  };
  const value = {
    ...system({
      color: {
        gray: { '50': color('#fafafa'), '900': color('#111111') },
        surface: color('{color.gray.50}', 'Page.'),
        accent: color('#2f6feb'),
        text: color('{color.gray.900}'),
      },
    }),
    modifiers: modes,
  };
  const parsed = DesignSystemSchema.parse(value);
  const values = (selection = {}) =>
    Object.fromEntries(
      Object.entries(resolveTokens(parsed, selection).color).map(([path, token]) => [
        path,
        token.$value,
      ]),
    );
  assert.deepEqual(values(), {
    'gray.50': '#fafafa',
    'gray.900': '#111111',
    surface: '#fafafa',
    accent: '#2f6feb',
    text: '#111111',
  });
  assert.deepEqual(values({ brand: 'beta', theme: 'dark', contrast: 'high' }), {
    'gray.50': '#fafafa',
    'gray.900': '#111111',
    surface: '#111111',
    accent: '#7c3aed',
    text: '#000000',
  });
  assert.equal(resolveTokens(parsed, { theme: 'dark' }).color.surface?.$description, 'Page.');
  // The values the file writes hold every combination's, so a check that matches against them
  // misses none. The two set only by a context are among them.
  const written = new Set(
    tokenLiterals(parsed).flatMap((set) => Object.values(set.color).map((token) => token.$value)),
  );
  assert.deepEqual(
    Object.values(values({ brand: 'beta', theme: 'dark', contrast: 'high' })).filter(
      (found) => !written.has(found),
    ),
    [],
  );
  assert.deepEqual(
    tokenSetsByMode(parsed).map(({ selection }) => modeName(selection)),
    ['the default modes', 'brand beta', 'theme dark', 'contrast high'],
  );

  const issue = (modifiers: object) => {
    const parsed = DesignSystemSchema.safeParse({ ...value, modifiers });
    return parsed.error?.issues.map((issue) => [issue.path.join('.'), issue.message]);
  };
  assert.deepEqual(
    issue({
      theme: { default: 'light', contexts: { light: {}, dark: { color: { new: color('#000') } } } },
    }),
    [
      [
        'modifiers.theme.contexts.dark.color.new',
        'theme dark sets color.new, which is not a token.',
      ],
    ],
  );
  assert.deepEqual(
    issue({
      ...modes,
      contrast: {
        default: 'default',
        contexts: { default: {}, high: { color: { gray: { '900': color('{color.text}') } } } },
      },
    }),
    [
      [
        'modifiers',
        'With contrast high, color.text refers to color.gray.900, and color.gray.900 leads back to color.text.',
      ],
    ],
  );
});
