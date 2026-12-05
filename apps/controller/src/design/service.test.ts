import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { encodeFrame } from '@crewkite/client';
import {
  type DesignFormat,
  type DesignSystem,
  flattenTokens,
  type Project,
} from '@crewkite/contracts';
import { hashCanonical } from '@crewkite/contracts/hash';
import { createTestClock, createTestIds } from '@crewkite/testkit';
import { git } from '../host/source.ts';
import { setup } from '../store/controller-fixture.ts';
import { Store } from '../store/index.ts';
import { DesignRefused, DesignSystems } from './service.ts';

const migrations = fileURLToPath(new URL('../../migrations/', import.meta.url));

const px = (value: number) => ({
  $type: 'dimension' as const,
  $value: { value, unit: 'px' as const },
});
const base: DesignSystem = {
  schema: 1,
  tokens: {
    color: { accent: { $type: 'color', $value: '#2f6feb' } },
    type: {},
    spacing: { sm: px(8) },
    radius: { sm: px(4) },
    shadow: {},
    motion: {},
  },
  components: [],
  rules: [],
};

/** A design service over a real store and a project folder of its own. */
function harness(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'crewkite-design-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = new Store(join(directory, 'state.sqlite'));
  t.after(() => store.close());
  store.applyMigrations(migrations);
  const clock = createTestClock();
  const project: Project = { id: createTestIds(clock.now())('prj'), name: 'shop', revision: 0 };
  store.transaction(() => store.put('project', project.id, 0, project));
  const folder = join(directory, 'shop');
  mkdirSync(folder);
  const design = new DesignSystems({
    store,
    now: clock.now,
    projectPath: (id) => (id === project.id ? folder : undefined),
  });
  // The controller runs every command in one store transaction. So do these calls.
  const save = (path: string, body: DesignSystem, expectedVersion: number) =>
    store.transaction(() =>
      design.save({ projectId: project.id, path, body, expectedVersion, confirm: 'explicit' }),
    );
  const refused = (run: () => unknown) => {
    try {
      run();
    } catch (failure) {
      if (failure instanceof DesignRefused) return failure.reason;
      throw failure;
    }
    return 'saved';
  };
  return { design, store, projectId: project.id, folder, directory, save, refused };
}

/** What a call returns, or its refusal with the reason and the next step. */
function outcome<T>(run: () => T): T | string {
  try {
    return run();
  } catch (failure) {
    if (failure instanceof DesignRefused) return `${failure.reason}: ${failure.next}`;
    throw failure;
  }
}

test('a save writes the file and the next version, and refuses a stale version or an edit on disk', (t) => {
  const { store, projectId, folder, directory, save, refused } = harness(t);
  const file = join(folder, 'design', 'system.json');

  const first = save('design/system.json', base, 0);
  assert(!('stale' in first));
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), base);
  assert.deepEqual(
    [first.record.version, first.record.versionHash, first.record.delivery],
    [1, hashCanonical(base), true],
  );
  assert.deepEqual(first.added, ['color.accent', 'spacing.sm', 'radius.sm']);

  const rule = {
    id: 'tokens-only',
    text: 'Use tokens',
    do: ['Use color.accent'],
    dont: [],
    example: 'color: var(--accent)',
  };
  const next: DesignSystem = {
    ...base,
    tokens: {
      ...base.tokens,
      color: { accent: { $type: 'color', $value: '#0055ff' } },
      spacing: { sm: px(8), md: px(16) },
      radius: {},
    },
    rules: [rule],
  };
  const second = save('design/system.json', next, 1);
  assert(!('stale' in second));
  assert.deepEqual(
    [second.added, second.changed, second.removed],
    [['spacing.md', 'rule:tokens-only'], ['color.accent'], ['radius.sm']],
  );
  assert.equal(store.designSystemVersion(projectId, 2)?.versionHash, hashCanonical(next));
  assert.equal(store.designSystem(projectId)?.versionHash, hashCanonical(next));

  assert.deepEqual(save('design/system.json', base, 1), { stale: 2 });

  // Someone edits the file by hand. Saving over it would lose that edit, so it refuses and the
  // edit stays. Saving the file's own content records it as the next version.
  const edited = JSON.stringify(base, null, 2);
  writeFileSync(file, edited);
  assert.equal(
    refused(() => save('design/system.json', next, 2)),
    'design-file-changed',
  );
  assert.equal(readFileSync(file, 'utf8'), edited);
  assert.equal(
    refused(() => save('design/system.json', base, 2)),
    'saved',
  );

  // A link inside the project can point anywhere. Nothing is written through it.
  const outside = join(directory, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, join(folder, 'linked'));
  assert.equal(
    refused(() => save('linked/system.json', base, 3)),
    'design-path-unsafe',
  );
  assert.equal(existsSync(join(outside, 'system.json')), false);
  assert.equal(store.designSystem(projectId)?.version, 3);
});

test('a read reports the file as current, changed, invalid with its line, or missing', (t) => {
  const { design, projectId, folder, save, refused } = harness(t);
  assert.deepEqual(design.read(projectId).read, {
    projectId,
    record: null,
    system: null,
    file: null,
    preview: null,
  });
  save('design-system.json', base, 0);
  const file = join(folder, 'design-system.json');
  const edited: DesignSystem = { ...base, tokens: { ...base.tokens, spacing: {} } };
  // Another tool may label the file 2 though it needs nothing past schema 1. It is the same version.
  const labelled: DesignSystem = { ...base, schema: 2 };
  // Line 7 holds color.accent's value.
  const invalid = JSON.stringify(base, null, 2).replace('"#2f6feb"', '12');
  const cases: [string, string | null, string, DesignSystem, RegExp | undefined][] = [
    ['as saved', JSON.stringify(base), 'current', base, undefined],
    ['labelled schema 2', JSON.stringify(labelled), 'current', labelled, undefined],
    ['edited on disk', JSON.stringify(edited), 'changed', edited, undefined],
    [
      'invalid',
      invalid,
      'invalid',
      base,
      /^design-system\.json: Line 7: tokens\.color\.accent\.\$value: /,
    ],
    ['missing', null, 'missing', base, undefined],
  ];
  for (const [name, text, state, shown, problem] of cases) {
    if (text === null) rmSync(file);
    else writeFileSync(file, text);
    const { read, next } = design.read(projectId);
    assert.equal(read.file, state, name);
    assert.deepEqual(read.system, shown, name);
    if (problem) assert.match(next ?? '', problem, name);
    else assert.equal(next, undefined, name);
  }
  writeFileSync(file, JSON.stringify(labelled));
  assert.equal(
    refused(() => save('design-system.json', labelled, 1)),
    'saved',
  );
});

test('turning delivery off changes the record and records no version', async (t) => {
  const { controller, command, draft, source } = await setup(t);
  const { projectId } = draft.payload as { projectId: string };
  const run = (name: string, payload: unknown, revision?: number) =>
    controller.execute(command(name, payload, revision), 'local-owner');
  const saved = await run(
    'SaveDesignSystem',
    { projectId, path: 'design-system.json', body: base, expectedVersion: 0, confirm: 'explicit' },
    0,
  );
  assert.equal(saved.data?.kind, 'design-system-saved');
  assert(saved.data?.kind === 'design-system-saved');
  assert.ok(existsSync(join(source.directory, 'design-system.json')));

  assert.equal(
    (await run('SetDesignSystemDelivery', { projectId, enabled: false }, 0)).outcome,
    'applied',
  );
  const read = await run('ReadDesignSystem', { projectId });
  assert(read.data?.kind === 'design-system');
  assert.deepEqual(read.data.record, { ...saved.data.record, delivery: false });
  assert.equal(read.data.file, 'current');
  assert.equal(controller.store.designSystemVersion(projectId, 2), undefined);
});

test('a preview declaration round trips, and an address off this computer or a shell is refused', async (t) => {
  const { controller, command, draft } = await setup(t);
  const { projectId } = draft.payload as { projectId: string };
  const run = (name: string, payload: unknown) =>
    controller.execute(command(name, payload, 0), 'local-owner');
  const read = async () => {
    const result = await controller.execute(
      command('ReadDesignSystem', { projectId }),
      'local-owner',
    );
    assert(result.data?.kind === 'design-system');
    return result.data.preview;
  };
  const views = [
    { name: 'home', path: '/' },
    { name: 'cart', path: '/cart?step=2' },
  ];
  const preview = { command: 'pnpm  dev', url: 'http://localhost:5173/', views };
  // The images are judged by the saved system, so a project needs one first.
  assert.equal(
    (await run('SetDesignPreview', { projectId, preview })).reason,
    'design-system-not-found',
  );
  await run('SaveDesignSystem', {
    projectId,
    path: 'design-system.json',
    body: base,
    expectedVersion: 0,
    confirm: 'explicit',
  });
  assert.equal((await run('SetDesignPreview', { projectId, preview })).outcome, 'applied');
  const kept = { command: 'pnpm dev', url: 'http://localhost:5173', views };
  assert.deepEqual(await read(), kept);

  const refusals: [string, unknown, string][] = [
    ['a LAN address', { ...kept, url: 'http://192.168.1.20:5173' }, 'invalid-command'],
    ['a lookalike host', { ...kept, url: 'http://localhost.example.com' }, 'invalid-command'],
    [
      'a view on another host',
      { ...kept, views: [{ name: 'home', path: '//example.com/' }] },
      'invalid-command',
    ],
    ['a shell', { ...kept, command: 'sh -c vite' }, 'preview-command-refused'],
  ];
  for (const [name, value, reason] of refusals) {
    assert.equal(
      (await run('SetDesignPreview', { projectId, preview: value })).reason,
      reason,
      name,
    );
    assert.deepEqual(await read(), kept, name);
  }
  assert.equal((await run('SetDesignPreview', { projectId, preview: null })).outcome, 'applied');
  assert.equal(await read(), null);
});

// Claim: a project scan reads only the style files HEAD holds, counts each value once per rule across
// its files and lines, passes the project's own CSS copy of its tokens, skips a file past the size
// limit by name, and counts each token's CSS variable reads under every name the project uses for it.
test('a project scan counts values by file and line and reads of each token at HEAD', (t) => {
  const { design, projectId, folder, save } = harness(t);
  const system: DesignSystem = {
    ...base,
    tokens: {
      ...base.tokens,
      color: { ...base.tokens.color, muted: { $type: 'color', $value: '#888888' } },
    },
  };
  save('design-system.json', system, 0);
  mkdirSync(join(folder, 'src'));
  const files: Record<string, string> = {
    'src/tokens.css':
      ':root {\n  --color-accent: #2f6feb;\n  --space-sm: 8px;\n  --brand: #ff0000;\n}\n',
    'src/card.css':
      '.card {\n  color: var(--color-accent);\n  padding: var(--space-sm);\n  border-color: #FF0000;\n  margin: 13px;\n}\n.note {\n  color: #ff0000;\n  background: var(--accent);\n}\n',
    'src/app.tsx':
      "export const App = () => <p style={{ color: '#ff0000', padding: 'var(--spacing-sm)' }} />;\n",
    'src/huge.css': `/*${'x'.repeat(1024 * 1024)}*/\n`,
    'src/notes.md': 'Not a style file.\n',
  };
  for (const [path, text] of Object.entries(files)) writeFileSync(join(folder, path), text);
  git(folder, ['init', '-q']);
  git(folder, ['add', '--', 'src']);
  git(folder, ['commit', '-qm', 'fixture'], undefined, {
    name: 'Fixture',
    email: 'fixture@example.invalid',
    at: '2026-10-15T18:00:00Z',
  });
  // A partial clone holds no blob it has not needed. The scan never asks for one it does not scan.
  const notes = git(folder, ['rev-parse', 'HEAD:src/notes.md']).toString('utf8').trim();
  rmSync(join(folder, '.git/objects', notes.slice(0, 2), notes.slice(2)));
  // A file the person has not committed is not part of the scan.
  writeFileSync(join(folder, 'src/draft.css'), '.draft {\n  color: #00ff00;\n}\n');

  const scan = design.scan(projectId);
  assert.deepEqual(
    [scan.files, scan.skipped, scan.skippedPaths, scan.total],
    [3, 1, ['src/huge.css'], 2],
  );
  assert.deepEqual(scan.values, [
    {
      rule: 'raw-color',
      found: '#ff0000',
      nearestToken: 'color.muted',
      files: 3,
      lines: 4,
      places: [
        { file: 'src/app.tsx', line: 1 },
        { file: 'src/card.css', line: 4 },
        { file: 'src/card.css', line: 8 },
        { file: 'src/tokens.css', line: 4 },
      ],
    },
    {
      rule: 'off-scale-spacing',
      found: '13px',
      nearestToken: 'spacing.sm',
      files: 1,
      lines: 1,
      places: [{ file: 'src/card.css', line: 5 }],
    },
  ]);
  assert.deepEqual(scan.usage, [
    {
      path: 'color.accent',
      variable: '--color-accent',
      reads: 2,
      sources: { files: 1, places: [{ file: 'src/card.css', reads: 2 }] },
    },
    { path: 'color.muted', variable: '--color-muted', reads: 0 },
    {
      path: 'spacing.sm',
      variable: '--spacing-sm',
      reads: 2,
      sources: {
        files: 2,
        places: [
          { file: 'src/app.tsx', reads: 1 },
          { file: 'src/card.css', reads: 1 },
        ],
      },
    },
    { path: 'radius.sm', variable: '--radius-sm', reads: 0 },
  ]);
});

// Claim: a file a resolver or a Tokens Studio metadata file names is read under the rules of a path
// the person chose. Nothing outside the project is read, through a link or not, and the import
// stops at the file bound. A resolver's work is bounded too: one file under many spellings is
// applied once, a resolver that would apply a 5,000-token file hundreds of times refuses, and
// dropping values that do not resolve ends in one pass for many loops and refuses past 32.
test('a resolver or metadata file cannot name a file outside the project, through a link, or past 32 files, or ask for unbounded work', (t) => {
  const { design, projectId, folder, directory } = harness(t);
  const outside = join(directory, 'outside.tokens.json');
  writeFileSync(outside, JSON.stringify({ color: { ink: { $type: 'color', $value: '#111111' } } }));
  symlinkSync(outside, join(folder, 'linked.tokens.json'));
  const resolver = (...refs: string[]) =>
    JSON.stringify({
      sets: { base: { sources: refs.map(($ref) => ({ $ref })) } },
      resolutionOrder: [{ $ref: '#/sets/base' }],
    });
  const sets = Array.from({ length: 32 }, (_, index) => `set${index}`);
  const contexts = Object.fromEntries(
    Array.from({ length: 64 }, (_, index) => [`b${index}`, [{ $ref: 'big.tokens.json' }]]),
  );
  type Tree = Record<string, Record<string, unknown>>;
  const moded = (base: Tree, modifiers: Record<string, unknown>) =>
    JSON.stringify({
      sets: { base: { sources: [base] } },
      modifiers,
      resolutionOrder: [
        { $ref: '#/sets/base' },
        ...Object.keys(modifiers).map((name) => ({ $ref: `#/modifiers/${name}` })),
      ],
    });
  // 200 loops of five tokens, each closed only with the last brand and every mode on. A pass drops
  // every token that fails in it, so one pass clears all 1,000 and the shadow stays.
  const px = { value: 1, unit: 'px' };
  const kinds = [
    ['color', 'color', '#111111'],
    ['spacing', 'dimension', px],
    ['radius', 'dimension', px],
    ['motion', 'duration', { value: 1, unit: 's' }],
    ['type', 'number', 1],
  ] as const;
  const groups = (): Tree => Object.fromEntries(kinds.map(([group]) => [group, {}]));
  const loops: Tree = {
    ...groups(),
    shadow: {
      kept: {
        $type: 'shadow',
        $value: { color: '#000000', offsetX: px, offsetY: px, blur: px, spread: px },
      },
    },
  };
  const steps = Array.from({ length: 5 }, groups);
  for (let loop = 0; loop < 200; loop++) {
    const [group, $type, $value] = kinds[loop % kinds.length] as (typeof kinds)[number];
    steps.forEach((step, at) => {
      loops[group][`l${loop}-${at}`] = { $type, $value };
      step[group][`l${loop}-${at}`] = { $type, $value: `{${group}.l${loop}-${(at + 1) % 5}}` };
    });
  }
  // A chain whose links fail in turn in the base and in theme dark, set off by a loop that closes
  // only with theme dark and contrast high. Each pass drops two links, so 80 take more than 32.
  const fixed = { $type: 'color', $value: '#000000' };
  const to = (path: string) => ({ $type: 'color', $value: `{color.${path}}` });
  const chain: Record<'base' | 'dark' | 'high', Record<string, unknown>> = {
    base: { a: fixed, b: fixed },
    dark: { a: to('b') },
    high: { b: to('a') },
  };
  for (let link = 0; link < 80; link++) {
    const next = to(link === 79 ? 'a' : `x${link + 1}`);
    const dark = link % 2 === 1;
    chain.base[`x${link}`] = dark ? fixed : next;
    chain.dark[`x${link}`] = dark ? next : fixed;
    if (!dark) chain.high[`x${link}`] = fixed;
  }
  const files: Record<string, string> = {
    'loops.resolver.json': moded(loops, {
      brand: {
        default: 'b0',
        contexts: Object.fromEntries(
          Array.from({ length: 12 }, (_, index) => [`b${index}`, index === 11 ? [steps[0]] : []]),
        ),
      },
      theme: { default: 'light', contexts: { light: [], dark: [steps[1]] } },
      contrast: { default: 'default', contexts: { default: [], high: [steps[2]] } },
      density: { default: 'comfortable', contexts: { comfortable: [], compact: [steps[3]] } },
      motion: { default: 'full', contexts: { full: [], reduced: [steps[4]] } },
    }),
    'chain.resolver.json': moded(
      { color: chain.base },
      {
        theme: { default: 'light', contexts: { light: [], dark: [{ color: chain.dark }] } },
        contrast: { default: 'default', contexts: { default: [], high: [{ color: chain.high }] } },
      },
    ),
    'big.tokens.json': JSON.stringify({
      color: Object.fromEntries(
        Array.from({ length: 5000 }, (_, index) => [
          `c${index}`,
          { $type: 'color', $value: '#2f6feb' },
        ]),
      ),
    }),
    'modes.resolver.json': JSON.stringify({
      resolutionOrder: Array.from({ length: 16 }, () => ({
        type: 'modifier',
        name: 'brand',
        contexts,
      })),
    }),
    'spelled.resolver.json': resolver(
      ...Array.from({ length: 8000 }, (_, index) => `d${index}/../big.tokens.json`),
    ),
    'outside.resolver.json': resolver('../outside.tokens.json'),
    'linked.resolver.json': resolver('linked.tokens.json'),
    'outside/$metadata.json': JSON.stringify({ tokenSetOrder: ['../../outside.tokens'] }),
    'outside/$themes.json': '[]',
    'many/$metadata.json': JSON.stringify({ tokenSetOrder: sets }),
    'many/$themes.json': '[]',
    ...Object.fromEntries(sets.map((set) => [`many/${set}.json`, '{}'])),
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(folder, dirname(path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
  const cases: [DesignFormat & ('w3c-tokens' | 'tokens-studio'), string][] = [
    ['w3c-tokens', 'outside.resolver.json'],
    ['w3c-tokens', 'linked.resolver.json'],
    ['tokens-studio', 'outside/$metadata.json'],
    ['tokens-studio', 'many/$metadata.json'],
    ['w3c-tokens', 'modes.resolver.json'],
    ['w3c-tokens', 'spelled.resolver.json'],
    ['w3c-tokens', 'loops.resolver.json'],
    ['w3c-tokens', 'chain.resolver.json'],
  ];
  const result = (source: (typeof cases)[number][0], path: string) => {
    const draft = outcome(() => design.import({ projectId, source, path }));
    return typeof draft === 'string'
      ? draft
      : `read ${flattenTokens(draft.system.tokens).length} tokens`;
  };
  assert.deepEqual(
    cases.map(([source, path]) => result(source, path)),
    [
      'design-path-unsafe: outside.resolver.json names ../outside.tokens.json, which is not a path inside the project.',
      'design-path-unsafe: linked.tokens.json must be a plain file inside the project, with no link on the way.',
      'design-import-empty: outside/$metadata.json holds no token CrewKite can keep. $metadata: ../../outside.tokens: is outside the project, so it is not read.',
      'design-file-invalid: many/$metadata.json names more files than the 32 one import reads.',
      'design-file-invalid: modes.resolver.json applies more than 256 sources or 65,536 tokens across its sets and contexts, so it is not read.',
      'read 200 tokens',
      'read 1 tokens',
      'design-file-invalid: chain.resolver.json: Dropping the values that do not resolve takes more than 32 passes, so the file is not read.',
    ],
  );
});

// Claim: an export answers in one frame, as the transport encodes it, or it refuses by name with
// the format and the size. Past the frame the answer would be lost as response-too-large.
test('an export fits one frame or refuses by name', (t) => {
  const { design, projectId, save } = harness(t);
  // Figma takes one file per brand with every token in it, so twelve brands turn this 70 KB
  // system into more than a frame holds. The W3C files write each brand's overrides alone.
  const color = Object.fromEntries(
    Array.from({ length: 150 }, (_, index) => [
      `c${index}`,
      { $type: 'color' as const, $value: '#2f6feb', $description: 'x'.repeat(400) },
    ]),
  );
  const brands = Object.fromEntries(
    Array.from({ length: 12 }, (_, index) => [
      `b${index}`,
      index === 0 ? {} : { color: { c0: { $type: 'color' as const, $value: '#000000' } } },
    ]),
  );
  save(
    'design/system.json',
    {
      ...base,
      schema: 2,
      tokens: { ...base.tokens, color },
      modifiers: { brand: { default: 'b0', contexts: brands } },
    },
    0,
  );
  const key = createTestIds()('cmd');
  const frame = (format: DesignFormat) =>
    outcome(
      () =>
        encodeFrame({
          type: 'result',
          key,
          result: {
            outcome: 'applied',
            data: { kind: 'design-system-export', ...design.export({ projectId, format }) },
          },
        }).byteLength,
    );
  assert.equal(typeof frame('w3c-tokens'), 'number');
  assert.match(
    String(frame('figma-variables')),
    /^design-export-too-large: The Figma variables export comes to 1,\d{3} KB, and one answer holds at most 1,020 KB\.$/,
  );
});
