import assert from 'node:assert/strict';
import test from 'node:test';
import { CommandSchema, type DesignTokens, type TokenSource } from '@crewkite/contracts';
import { scanDesignProject } from '../thread/commands.ts';
import { drawSheet, filterEntries, modeLabel, modeRows, sheetEntries } from './sheet.ts';

const color = (value: string) => ({ $type: 'color' as const, $value: value });
const source: TokenSource = {
  schema: 2,
  tokens: {
    color: {
      blue: { '300': color('#93c5fd'), '600': color('#2563eb') },
      gray: { '50': color('#f9fafb'), '900': color('#111827') },
      accent: color('{color.blue.600}'),
      surface: color('{color.gray.50}'),
      button: { bg: color('{color.accent}') },
    },
    type: {},
    spacing: {},
    radius: {},
    shadow: {},
    motion: {},
  } as DesignTokens,
  modifiers: {
    contrast: { default: 'default', contexts: { default: {}, high: {} } },
    theme: {
      default: 'light',
      contexts: {
        light: {},
        dark: {
          color: { accent: color('{color.blue.300}'), surface: color('{color.gray.900}') },
        },
      },
    },
  },
};

// Claim: the tier filter and the text filter narrow the sheet together, and the text matches a
// token's chain and resolved value as well as its own path, so searching a primitive or a hex
// finds what reads it.
test('the sheet filters by tier and by text through the chain', () => {
  const entries = sheetEntries(source, {}, null);
  const paths = (tier: Parameters<typeof filterEntries>[1], text: string) =>
    filterEntries(entries, tier, text).map((entry) => entry.path);
  assert.deepEqual(paths('primitive', ''), [
    'color.blue.300',
    'color.blue.600',
    'color.gray.50',
    'color.gray.900',
  ]);
  assert.deepEqual(paths('all', 'BLUE.600'), ['color.blue.600', 'color.accent', 'color.button.bg']);
  assert.deepEqual(paths('component', 'blue.600'), ['color.button.bg']);
  assert.deepEqual(paths('semantic', '#F9FAFB'), ['color.surface']);
  assert.deepEqual(paths('all', 'gray.900'), ['color.gray.900']);
});

// Claim: picking a mode redraws every specimen through that mode's references and marks the
// tokens whose value moved from the defaults, and the switch lists modifiers in the order they
// apply whatever order the file writes them in. A context the draft no longer has draws in its
// default, and a draft that does not resolve draws the saved version.
test('a picked mode redraws the chain and marks the tokens that moved', () => {
  const rows = modeRows(source);
  assert.deepEqual(
    rows.map((row) => [row.name, row.default, row.contexts, row.sets]),
    [
      ['theme', 'light', ['light', 'dark'], 2],
      ['contrast', 'default', ['default', 'high'], 0],
    ],
  );
  assert.equal(modeLabel(rows, { contrast: 'high' }), 'Light, high contrast');

  const byPath = new Map(sheetEntries(source, { theme: 'dark' }, null).map((e) => [e.path, e]));
  const bg = byPath.get('color.button.bg');
  assert.deepEqual(bg?.chain, ['color.accent', 'color.blue.300']);
  assert.equal(bg?.text, '#93c5fd');
  assert.deepEqual(
    [...byPath.values()].filter((entry) => entry.moved).map((entry) => entry.path),
    ['color.accent', 'color.surface', 'color.button.bg'],
  );
  assert.ok(sheetEntries(source, {}, null).every((entry) => !entry.moved));

  const drawn = drawSheet(source, source, { theme: 'sepia', contrast: 'high' }, null);
  assert.deepEqual([drawn?.picked, drawn?.saved], [{ contrast: 'high' }, false]);
  const broken: TokenSource = {
    ...source,
    tokens: {
      ...source.tokens,
      color: { ...source.tokens.color, accent: color('{color.blue.950}') },
    },
  };
  const fallback = drawSheet(broken, source, { theme: 'dark' }, null);
  assert.equal(fallback?.saved, true);
  assert.equal(fallback?.entries.find((entry) => entry.path === 'color.accent')?.text, '#93c5fd');
});

// Claim: the sheet calls a token unused only after a scan has counted its reads, and a reference
// written in any mode counts as a use, so a primitive only the dark theme reads is not offered up
// as dead.
test('a token is unused only when a scan read nothing and no mode refers to it', () => {
  assert.ok(sheetEntries(source, {}, null).every((entry) => entry.uses === null));

  const usage = sheetEntries(source, {}, null).map(({ path, variable }) => ({
    path,
    variable,
    reads: path === 'color.button.bg' ? 3 : 0,
  }));
  const uses = Object.fromEntries(
    sheetEntries(source, {}, usage).map((entry) => [entry.path, entry.uses]),
  );
  assert.deepEqual(uses, {
    'color.blue.300': 1,
    'color.blue.600': 1,
    'color.gray.50': 1,
    'color.gray.900': 1,
    'color.accent': 1,
    'color.surface': 0,
    'color.button.bg': 3,
  });
});

test('the Design page sends the project scan as a read command', async () => {
  const projectId = 'prj_01KP0000000000000000000001';
  const scan = await scanDesignProject(
    {
      command: async (input) => {
        const sent = CommandSchema.parse({
          ...input,
          protocol: 1,
          key: 'cmd_01KP0000000000000000000001',
          actor: { kind: 'desktop', id: 'fixture' },
        });
        assert.equal(sent.command, 'ScanDesignProject');
        assert.deepEqual(sent.payload, { projectId });
        return {
          outcome: 'applied',
          data: {
            kind: 'design-project-scan',
            projectId,
            commit: null,
            versionHash: 'a'.repeat(64),
            files: 0,
            skipped: 0,
            skippedPaths: [],
            values: [],
            total: 0,
            usage: [],
          },
        };
      },
      subscribe: () => () => {},
    },
    projectId,
  );
  assert.deepEqual(scan.usage, []);
});
