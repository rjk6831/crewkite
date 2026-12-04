import assert from 'node:assert/strict';
import test from 'node:test';
import type { DesignSystem } from '@crewkite/contracts';
import {
  contrastLabel,
  contrastRatio,
  diffLines,
  EMPTY_SYSTEM,
  fromModel,
  type Rgba,
  revertLine,
  type TokenDraft,
  toModel,
} from './model.ts';

const hex = (value: string): Rgba => {
  const [red, green, blue, alpha = 255] = (value.slice(1).match(/../g) ?? []).map((pair) =>
    Number.parseInt(pair, 16),
  );
  return [red ?? 0, green ?? 0, blue ?? 0, alpha / 255];
};

// Claim: a swatch prints the WCAG ratio rounded down, so a pair just under 4.5 never prints as
// 4.5 and reads as passing; a translucent color is judged as painted over its background.
test('contrast prints the ratio rounded down and passes AA only from 4.5', () => {
  assert.equal(contrastLabel(contrastRatio(hex('#000000'), hex('#ffffff'))), '21.0:1 AA');
  assert.equal(
    contrastRatio(hex('#000000'), hex('#ffffff')),
    contrastRatio(hex('#ffffff'), hex('#000000')),
  );
  // #777 on white is 4.48:1. Rounding to the nearest tenth would print a passing 4.5.
  assert.equal(contrastLabel(contrastRatio(hex('#777777'), hex('#ffffff'))), '4.4:1 fails AA');
  assert.equal(contrastLabel(contrastRatio(hex('#767676'), hex('#ffffff'))), '4.5:1 AA');
  // Half-transparent black over white reads as the grey it paints, 4.00:1. Opaque black is 21:1.
  assert.equal(contrastLabel(contrastRatio(hex('#00000080'), hex('#ffffff'))), '4.0:1 fails AA');
});

const color = (value: string) => ({ $type: 'color' as const, $value: value });
const px = (value: number) => ({
  $type: 'dimension' as const,
  $value: { value, unit: 'px' as const },
});
const saved: DesignSystem = {
  ...EMPTY_SYSTEM,
  tokens: {
    ...EMPTY_SYSTEM.tokens,
    color: { brand: color('#2f6feb'), text: color('#1d2433'), danger: color('#c43d3d') },
    spacing: { '3': px(12), odd: px(13) },
    radius: { pill: px(999) },
  },
  rules: [
    {
      id: 'primary',
      text: 'One primary action per view.',
      do: [],
      dont: [],
      example: 'background: color.brand;',
    },
  ],
};

// Claim: the review lists what a save changes. A token that left one name and arrived under
// another with the same value is one rename, which lists the rules still naming the old token; a
// removal and an addition with different values stay two lines. Revert undoes one line only. A
// name typed or reverted under a token that still stands is a problem on both rows, and the review
// still builds. A schema 1 value in braces stays plain text until the person types it again, an
// edit that needs schema 2 names each such row, and the review lists one an import turns into a
// reference.
test('the diff reads a same-value move as a rename and reverts one line at a time', () => {
  const edited: DesignSystem = {
    ...saved,
    tokens: {
      ...saved.tokens,
      color: { accent: color('#2f6feb'), text: color('#111827'), warning: color('#b7791f') },
      spacing: { '3': px(16), odd: px(13), '6': px(24) },
      radius: {},
    },
  };
  const lines = diffLines(saved, edited);
  assert.deepEqual(
    lines.map(({ kind, text }) => `${kind}: ${text}`),
    [
      'renamed: Renamed color.brand to color.accent',
      'changed: Changed color.text #1d2433 to #111827',
      'added: Added color.warning #b7791f',
      'removed: Removed color.danger',
      'changed: Changed spacing.3 12px to 16px',
      'added: Added spacing.6 24px',
      'removed: Removed radius.pill',
    ],
  );
  assert.deepEqual(lines[0]?.named, ['One primary action per view.']);

  // Reverting the rename alone brings brand back and leaves every other edit in place.
  const model = revertLine(toModel(edited), saved, lines[0] as (typeof lines)[number]);
  const after = fromModel(model, () => true);
  assert.deepEqual(after.problems, []);
  assert.deepEqual(
    diffLines(saved, after.system).map(({ text }) => text),
    lines.slice(1).map(({ text }) => text),
  );
  // An unchanged load is no change at all.
  assert.deepEqual(diffLines(saved, fromModel(toModel(saved), () => true).system), []);

  const isColor = (value: string) => value.startsWith('#');
  const typed = toModel(saved);
  typed.tokens.color.push({
    key: 'n1',
    name: 'brand.500',
    type: 'color',
    value: '#1f4fd6',
    description: '',
  });
  const clashed = fromModel(typed, isColor);
  assert.deepEqual(
    clashed.problems.map(({ label, message }) => `${label}: ${message}`),
    [
      'color.brand: Another token is nested under this name.',
      'color.brand.500: This name is nested under another token.',
    ],
  );
  assert.deepEqual(clashed.system.tokens.color, saved.tokens.color);
  // A row with a problem keeps its loaded token only while no accepted row clashes with its name.
  const moved = toModel(saved);
  const brand = moved.tokens.color[0] as (typeof moved.tokens.color)[number];
  moved.tokens.color[0] = { ...brand, name: 'accent', value: 'blue-ish' };
  moved.tokens.color.push({
    key: 'n2',
    name: 'brand.500',
    type: 'color',
    value: '#1f4fd6',
    description: '',
  });
  const built = fromModel(moved, isColor);
  assert.deepEqual(
    built.problems.map(({ label, message }) => `${label}: ${message}`),
    ['color.accent: Not a CSS color.'],
  );
  assert.deepEqual(Object.keys(built.system.tokens.color), ['text', 'danger', 'brand']);
  // Two loaded rows can clash too: an import that holds brand, with the saved brand.500 reverted.
  const nested: DesignSystem = {
    ...saved,
    schema: 2,
    tokens: { ...saved.tokens, color: { brand: { '500': color('#2f6feb') } } },
  };
  const imported: DesignSystem = {
    ...saved,
    tokens: { ...saved.tokens, color: { brand: color('#111111') } },
  };
  const removed = diffLines(nested, imported).find((line) => line.kind === 'removed');
  assert(removed);
  const reverted = fromModel(revertLine(toModel(imported), nested, removed), isColor);
  assert.deepEqual(
    reverted.problems.map(({ label }) => label),
    ['color.brand.500', 'color.brand'],
  );

  const one: DesignSystem = {
    ...saved,
    schema: 1,
    tokens: {
      ...saved.tokens,
      color: { blue: color('#0000ff'), link: color('{color.blue}') },
      type: { ui: { $type: 'fontFamily', $value: '{brand font}' } },
    },
  };
  const add = (model: ReturnType<typeof toModel>, name: string) => {
    model.tokens.color.push({ key: name, name, type: 'color', value: '#888888', description: '' });
    return fromModel(model, isColor);
  };
  const flat = add(toModel(one), 'muted');
  assert.deepEqual([flat.system.schema, flat.problems], [1, []]);
  assert.deepEqual(
    diffLines(one, flat.system).map(({ text }) => text),
    ['Added color.muted #888888'],
  );
  const deeper = toModel(one);
  assert.deepEqual(
    add(deeper, 'gray.500').problems.map(({ label, field }) => `${label} ${field}`),
    ['color.link value', 'type.ui value'],
  );
  // Typing the link again makes it a reference on purpose, and the font family gets a real name.
  deeper.tokens.color[1] = { ...(deeper.tokens.color[1] as TokenDraft), literal: false };
  deeper.tokens.type[0] = {
    ...(deeper.tokens.type[0] as TokenDraft),
    value: 'Brand Sans',
    literal: false,
  };
  const retyped = fromModel(deeper, isColor);
  assert.deepEqual([retyped.system.schema, retyped.problems], [2, []]);
  // An import that writes the same text as an alias moves the file to schema 2, and the review
  // lists the value it turns into a reference. Reverting that line keeps it plain text.
  const imported2: DesignSystem = {
    ...one,
    schema: 2,
    tokens: {
      ...one.tokens,
      color: { ...one.tokens.color, muted: color('#888888') },
      type: {},
    },
  };
  const adopted = diffLines(one, fromModel(toModel(imported2), isColor).system);
  assert.deepEqual(
    adopted.map(({ text }) => text),
    [
      'Changed color.link {color.blue} from plain text to a reference',
      'Added color.muted #888888',
      'Removed type.ui',
    ],
  );
  const kept = fromModel(
    revertLine(toModel(imported2), one, adopted[0] as (typeof adopted)[number]),
    isColor,
  );
  assert.deepEqual(
    [kept.system.schema, diffLines(one, kept.system).map(({ text }) => text)],
    [1, ['Added color.muted #888888', 'Removed type.ui']],
  );
});
