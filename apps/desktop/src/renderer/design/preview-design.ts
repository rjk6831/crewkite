import {
  type ChatChangeEntry,
  type CommandResult,
  type DesignFinding,
  type DesignScanValue,
  type DesignSystem,
  type DesignSystemRecord,
  flattenTokens,
} from '@crewkite/contracts';

// The design system and findings the browser preview answers with. A `state` query parameter
// picks one named state, so the screenshot script can open each of them on stable data:
// design-empty (the default), design-probing, design-describe-refused, design-record, design-tiers,
// design-conflict, design-stale, design-missing, design-invalid, findings, findings-none,
// findings-empty, findings-running, findings-error, findings-cap, findings-older and
// findings-states. Conflict and stale change the file or the record from the first read after the
// window is returned to, which is when the open editor reads again. Counting reads does not find
// that moment, since other parts of Settings read the design system too. setup-empty has no
// design system, as design-empty.

const px = (value: number) => ({
  $type: 'dimension' as const,
  $value: { value, unit: 'px' as const },
});
const color = (value: string, description?: string) => ({
  $type: 'color' as const,
  $value: value,
  ...(description ? { $description: description } : {}),
});
const layer = (y: number, blur: number, spread: number, shade: string) => ({
  color: shade,
  offsetX: { value: 0, unit: 'px' as const },
  offsetY: { value: y, unit: 'px' as const },
  blur: { value: blur, unit: 'px' as const },
  spread: { value: spread, unit: 'px' as const },
});

const SAMPLE: DesignSystem = {
  schema: 1,
  tokens: {
    color: {
      background: color('#ffffff', 'Page background.'),
      surface: color('#f6f7f9', 'Cards and raised panels.'),
      border: color('#d9dee7'),
      text: color('#1d2433', 'Body text.'),
      'text-muted': color('#5b6577', 'Secondary text and captions.'),
      'text-faint': color('#9aa3b2', 'Placeholders only.'),
      accent: color('#2f6feb', 'Links and the one primary action per view.'),
      'accent-ink': color('#ffffff', 'Text on the accent.'),
      danger: color('#c43d3d'),
      success: color('#2f8a4e'),
      scrim: color('oklch(0.2 0.02 260 / 0.6)', 'Behind a modal.'),
    },
    type: {
      sans: { $type: 'fontFamily', $value: ['Inter', 'system-ui', 'sans-serif'] },
      mono: { $type: 'fontFamily', $value: ['JetBrains Mono', 'monospace'] },
      regular: { $type: 'fontWeight', $value: 400 },
      semibold: { $type: 'fontWeight', $value: 600 },
      sm: px(12),
      base: px(14),
      lg: px(18),
      xl: px(24),
      display: px(32),
      leading: { $type: 'number', $value: 1.5 },
    },
    spacing: {
      '1': px(4),
      '2': px(8),
      '3': px(12),
      '4': px(16),
      '6': px(24),
      '8': px(32),
      hairline: px(3),
    },
    radius: { sm: px(4), md: px(8), lg: px(12), pill: px(999) },
    shadow: {
      raised: { $type: 'shadow', $value: layer(1, 2, 0, '#1d24331a') },
      overlay: {
        $type: 'shadow',
        $value: [layer(8, 24, 0, '#1d243329'), layer(2, 6, 0, '#1d24331f')],
      },
      focus: { $type: 'shadow', $value: layer(0, 0, 3, '#2f6feb59') },
    },
    motion: {
      fast: { $type: 'duration', $value: { value: 120, unit: 'ms' } },
      base: { $type: 'duration', $value: { value: 200, unit: 'ms' } },
      standard: { $type: 'cubicBezier', $value: [0.2, 0, 0, 1] },
      enter: { $type: 'cubicBezier', $value: [0, 0, 0.2, 1] },
    },
  },
  components: [
    {
      id: 'button',
      name: 'Button',
      do: ['One primary button per view.', 'Primary buttons fill with color.accent.'],
      dont: ['Do not use the accent for a destructive action.'],
      example: '<button class="button primary">Save changes</button>',
    },
    {
      id: 'card',
      name: 'Card',
      do: ['Pad cards with spacing.4.', 'Round with radius.md and lift with shadow.raised.'],
      dont: ['Do not nest a card in a card.'],
      example: '.card {\n  padding: var(--spacing-4);\n  border-radius: var(--radius-md);\n}',
    },
  ],
  rules: [
    {
      id: 'one-primary-action',
      text: 'One primary action per view, in color.accent.',
      do: ['Make the next step the primary action.'],
      dont: ['Do not put two primary buttons side by side.'],
      example: 'background: color.accent;',
    },
    {
      id: 'tokens-only',
      text: 'Take every color, space, radius and shadow from the tokens.',
      do: ['Use a spacing token for every margin, padding and gap.'],
      dont: ['Do not write a hex color in a component.'],
      example: 'gap: var(--spacing-3);',
    },
  ],
};

const ref = (path: string) => color(`{${path}}`);
const ramp = (steps: Record<string, string>) =>
  Object.fromEntries(Object.entries(steps).map(([step, value]) => [step, color(value)]));
const alias = <T extends string>(type: T, path: string) => ({ $type: type, $value: `{${path}}` });

/**
 * A schema 2 system with all three tiers and every modifier, so the sheet shows ramps, references,
 * chains, the mode switch and the tokens a mode moves.
 */
const TIERED = {
  schema: 2,
  tokens: {
    color: {
      blue: ramp({
        50: '#eff5ff',
        100: '#dbe7fe',
        200: '#bfd3fe',
        300: '#93b4fd',
        400: '#6090fa',
        500: '#3b6ef6',
        600: '#2556eb',
        700: '#1d44d8',
        800: '#1e3aaf',
        900: '#1e348a',
      }),
      gray: ramp({
        0: '#ffffff',
        50: '#f7f8fa',
        100: '#eef0f3',
        200: '#d9dee7',
        400: '#9aa3b2',
        600: '#5b6577',
        800: '#2b3242',
        900: '#1d2433',
        950: '#11151f',
      }),
      red: ramp({ 100: '#fde4e4', 400: '#ea7b7b', 600: '#c43d3d', 900: '#5c1d1d' }),
      green: ramp({ 100: '#dcf3e4', 400: '#5cc285', 600: '#2f8a4e' }),
      amber: ramp({ 100: '#fdf0d5', 500: '#d4890f' }),
      bg: ref('color.gray.0'),
      surface: ref('color.gray.50'),
      border: ref('color.gray.200'),
      text: ref('color.gray.900'),
      'text-muted': ref('color.gray.600'),
      action: ref('color.blue.600'),
      'action-hover': ref('color.blue.700'),
      'action-soft': ref('color.blue.100'),
      'on-action': ref('color.gray.0'),
      focus: ref('color.blue.500'),
      danger: ref('color.red.600'),
      'danger-soft': ref('color.red.100'),
      success: ref('color.green.600'),
      warning: ref('color.amber.500'),
      button: {
        background: ref('color.action'),
        'background-hover': ref('color.action-hover'),
        text: ref('color.on-action'),
      },
      input: { border: ref('color.border'), 'border-focus': ref('color.focus') },
      card: { background: ref('color.surface') },
      alert: { background: ref('color.danger-soft'), text: ref('color.danger') },
    },
    type: {
      font: {
        sans: { $type: 'fontFamily', $value: ['Inter', 'system-ui', 'sans-serif'] },
        mono: { $type: 'fontFamily', $value: ['JetBrains Mono', 'monospace'] },
      },
      weight: {
        regular: { $type: 'fontWeight', $value: 400 },
        semibold: { $type: 'fontWeight', $value: 600 },
      },
      size: { 12: px(12), 14: px(14), 16: px(16), 20: px(20), 28: px(28) },
      body: alias('dimension', 'type.size.14'),
      heading: alias('dimension', 'type.size.20'),
      button: { size: alias('dimension', 'type.body') },
    },
    spacing: {
      space: { 1: px(4), 2: px(8), 3: px(12), 4: px(16), 6: px(24), 8: px(32) },
      gap: alias('dimension', 'spacing.space.3'),
      inset: alias('dimension', 'spacing.space.4'),
      button: { padding: alias('dimension', 'spacing.inset') },
    },
    radius: {
      r: { 2: px(4), 4: px(8), 6: px(12) },
      pill: px(999),
      control: alias('dimension', 'radius.r.2'),
      card: alias('dimension', 'radius.r.4'),
      button: alias('dimension', 'radius.control'),
    },
    shadow: {
      raised: { $type: 'shadow', $value: layer(1, 2, 0, '#1d24331a') },
      overlay: {
        $type: 'shadow',
        $value: [layer(8, 24, 0, '#1d243329'), layer(2, 6, 0, '#1d24331f')],
      },
      card: alias('shadow', 'shadow.raised'),
    },
    motion: {
      fast: { $type: 'duration', $value: { value: 120, unit: 'ms' } },
      base: { $type: 'duration', $value: { value: 200, unit: 'ms' } },
      standard: { $type: 'cubicBezier', $value: [0.2, 0, 0, 1] },
      enter: alias('duration', 'motion.base'),
    },
  },
  modifiers: {
    brand: { default: 'main', contexts: { main: {} } },
    theme: {
      default: 'light',
      contexts: {
        light: {},
        dark: {
          color: {
            bg: ref('color.gray.950'),
            surface: ref('color.gray.900'),
            border: ref('color.gray.600'),
            text: ref('color.gray.0'),
            'text-muted': ref('color.gray.200'),
            action: ref('color.blue.300'),
            'action-hover': ref('color.blue.200'),
            'action-soft': ref('color.blue.900'),
            'on-action': ref('color.gray.950'),
            focus: ref('color.blue.400'),
            danger: ref('color.red.400'),
            'danger-soft': ref('color.red.900'),
            success: ref('color.green.400'),
          },
        },
      },
    },
    contrast: {
      default: 'default',
      contexts: {
        default: {},
        high: { color: { 'text-muted': ref('color.text'), border: ref('color.text-muted') } },
      },
    },
    density: {
      default: 'comfortable',
      contexts: {
        comfortable: {},
        compact: {
          spacing: {
            gap: alias('dimension', 'spacing.space.2'),
            inset: alias('dimension', 'spacing.space.3'),
          },
        },
      },
    },
    motion: {
      default: 'full',
      contexts: {
        full: {},
        reduced: {
          motion: {
            fast: { $type: 'duration', $value: { value: 0, unit: 'ms' } },
            base: { $type: 'duration', $value: { value: 0, unit: 'ms' } },
          },
        },
      },
    },
  },
  components: SAMPLE.components,
  rules: SAMPLE.rules,
} as DesignSystem;

/** What a stylesheet import reads: tokens only, since CSS holds no rules. */
const CSS_DRAFT: DesignSystem = { ...structuredClone(SAMPLE), components: [], rules: [] };
const EDITED_ON_DISK: DesignSystem = (() => {
  const system = structuredClone(SAMPLE);
  system.tokens.color.accent = color('#1f5fd6', 'Links and the one primary action per view.');
  system.tokens.color['accent-hover'] = color('#174fb8');
  return system;
})();

const hash = (version: number) => version.toString(16).padStart(64, '0');

// What the project scan finds in the preview: values that go around the system, most lines first.
const SCAN_VALUES: DesignScanValue[] = [
  {
    rule: 'raw-color',
    found: '#3b82f6',
    nearestToken: 'color.accent',
    files: 3,
    lines: 6,
    places: [
      { file: 'src/components/card.css', line: 14 },
      { file: 'src/components/card.css', line: 27 },
      { file: 'src/pages/checkout.css', line: 8 },
      { file: 'src/pages/checkout.css', line: 63 },
      { file: 'src/styles/legacy.css', line: 112 },
      { file: 'src/styles/legacy.css', line: 140 },
    ],
  },
  {
    rule: 'off-scale-spacing',
    found: '13px',
    nearestToken: 'spacing.3',
    files: 2,
    lines: 5,
    places: [
      { file: 'src/components/card.css', line: 22 },
      { file: 'src/components/card.css', line: 41 },
      { file: 'src/pages/cart.css', line: 9 },
      { file: 'src/pages/cart.css', line: 30 },
      { file: 'src/pages/cart.css', line: 51 },
    ],
  },
  {
    rule: 'off-scale-radius',
    found: '6px',
    nearestToken: 'radius.md',
    files: 2,
    lines: 3,
    places: [
      { file: 'src/components/card.css', line: 4 },
      { file: 'src/components/badge.css', line: 3 },
      { file: 'src/components/badge.css', line: 18 },
    ],
  },
  {
    rule: 'unknown-font',
    found: 'Helvetica Neue',
    nearestToken: null,
    files: 1,
    lines: 1,
    places: [{ file: 'src/components/Button.tsx', line: 31 }],
  },
];
const findingId = (index: number) => `dsf_01${String(index).padStart(24, '0')}`;

// Each finding's line holds the value it names, so Changes at a line shows the literal.
const CARD_CSS = [
  '.card {',
  '  display: grid;',
  '  color: #2f8a4e;',
  '  border-radius: 6px;',
  '  background: var(--color-surface);',
  '  box-shadow: var(--shadow-raised);',
  '}',
  '',
  '.card-header {',
  '  display: flex;',
  '  align-items: center;',
  '  gap: var(--spacing-2);',
  '  border-bottom: 1px solid var(--color-border);',
  '  border-color: #3b82f6;',
  '}',
  '',
  '.card-title {',
  '  color: #2563eb;',
  '}',
  '',
  '.card-body {',
  '  gap: 13px;',
  '  color: var(--color-text);',
  '}',
];
const BUTTON_TSX = [
  'export function Button({ label }: { label: string }) {',
  '  return (',
  '    <button',
  '      type="button"',
  '      className="button"',
  "      style={{ fontFamily: 'Helvetica Neue', boxShadow: '0 6px 18px rgba(0, 0, 0, 0.28)' }}",
  '    >',
  '      {label}',
  '    </button>',
  '  );',
  '}',
];

/** The style files the findings point at, as Changes lists them. */
function changedFiles(): ChatChangeEntry[] {
  const added = (path: string, lines: string[], key: string): ChatChangeEntry => ({
    path,
    additions: lines.length,
    deletions: 0,
    patch: [
      '--- /dev/null',
      `+++ b/${path}`,
      `@@ -0,0 +1,${lines.length} @@`,
      ...lines.map((line) => `+${line}`),
      '',
    ].join('\n'),
    hunks: [
      { key, oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length, decision: 'undecided' },
    ],
    hunkControls: true,
    decided: false,
  });
  // The button file offsets its lines, so line 31 of the finding falls inside the hunk.
  const offset = Array.from({ length: 25 }, (_, index) => `// ${index + 1}`);
  return [
    added('src/components/Button.tsx', [...offset, ...BUTTON_TSX], 'c'.repeat(64)),
    added('src/components/card.css', CARD_CSS, 'e'.repeat(64)),
  ];
}

export function designPreview(state: string | null, projectId: string, taskId: string) {
  const findingsState = state?.startsWith('findings') ?? false;
  const startVersion = findingsState ? 5 : 4;
  let record: DesignSystemRecord | null =
    !state ||
    state === 'design-empty' ||
    state === 'design-probing' ||
    state === 'design-describe-refused' ||
    state === 'setup-empty'
      ? null
      : {
          projectId,
          path: 'design-system.json',
          version: startVersion,
          versionHash: hash(startVersion),
          delivery: true,
          enforcement: 'refuse',
          updatedAt: '2026-11-18T14:02:00.000Z',
        };
  let system: DesignSystem | null = record
    ? structuredClone(state === 'design-tiers' ? TIERED : SAMPLE)
    : null;
  let file: 'current' | 'changed' | 'missing' | 'invalid' | null = record
    ? state === 'design-missing'
      ? 'missing'
      : state === 'design-invalid'
        ? 'invalid'
        : 'current'
    : null;
  let returned = false;
  if (typeof window !== 'undefined')
    window.addEventListener('focus', () => {
      returned = true;
    });

  const finding = (
    index: number,
    path: string,
    line: number,
    rule: DesignFinding['rule'],
    found: string,
    nearestToken: string | null,
    extra: Partial<DesignFinding> = {},
  ): DesignFinding => ({
    id: findingId(index),
    taskId,
    file: path,
    line,
    rule,
    found,
    nearestToken,
    state: 'open',
    reason: null,
    versionHash: hash(5),
    ...extra,
  });
  const card = 'src/components/card.css';
  const button = 'src/components/Button.tsx';
  const three = () => [
    finding(1, card, 14, 'raw-color', '#3b82f6', 'color.accent'),
    finding(2, card, 22, 'off-scale-spacing', '13px', 'spacing.3'),
    finding(3, button, 31, 'unknown-font', 'Helvetica Neue', null),
  ];
  let findings: DesignFinding[] = [];
  let checked: string | null = null;
  if (state === 'findings' || state === 'findings-running' || state === 'findings-error') {
    findings = three();
    checked = hash(5);
  } else if (state === 'findings-empty') checked = hash(5);
  else if (state === 'findings-older') {
    findings = three().map((row) => ({ ...row, versionHash: hash(4) }));
    checked = hash(4);
  } else if (state === 'findings-states') {
    findings = [
      ...three(),
      // A tie between two steps names the larger one, as the check does.
      finding(4, card, 4, 'off-scale-radius', '6px', 'radius.md', { state: 'sent' }),
      finding(5, button, 31, 'unknown-shadow', '0 6px 18px rgba(0, 0, 0, 0.28)', 'shadow.overlay', {
        state: 'allowed',
        reason: "Matches the marketing site's modal until it moves to the tokens.",
      }),
      finding(6, card, 18, 'raw-color', '#2563eb', 'color.accent', {
        reason: 'Draft open. This resolves when a saved version holds the value.',
      }),
      finding(7, card, 3, 'raw-color', '#2f8a4e', 'color.success', {
        state: 'updated',
        reason: 'Version 5 holds this value as color.success.',
        versionHash: hash(4),
      }),
      finding(8, card, 9, 'off-scale-spacing', '10px', 'spacing.3', { state: 'resolved' }),
    ];
    checked = hash(5);
  } else if (state === 'findings-cap') {
    const rules: DesignFinding['rule'][] = ['raw-color', 'off-scale-spacing', 'off-scale-radius'];
    findings = Array.from({ length: 500 }, (_, index) => {
      const rule = rules[index % 3] as DesignFinding['rule'];
      return finding(
        index + 1,
        `src/legacy/screen-${String(Math.floor(index / 25) + 1).padStart(2, '0')}.css`,
        (index % 25) * 4 + 2,
        rule,
        rule === 'raw-color' ? '#3b82f6' : rule === 'off-scale-radius' ? '6px' : '13px',
        rule === 'raw-color'
          ? 'color.accent'
          : rule === 'off-scale-radius'
            ? 'radius.md'
            : 'spacing.3',
      );
    });
    checked = hash(5);
  }

  const applied = (data: unknown, next?: string) =>
    ({ outcome: 'applied', data, ...(next ? { next } : {}) }) as unknown as CommandResult;
  const blocked = (reason: string, next: string) =>
    ({ outcome: 'blocked', reason, next }) as CommandResult;
  const findingsRead = () =>
    applied({
      kind: 'design-findings',
      taskId,
      versionHash: checked,
      findings: structuredClone(findings),
    });

  function read(): CommandResult {
    if (record && returned && state === 'design-conflict' && file === 'current' && system) {
      file = 'changed';
      system = structuredClone(EDITED_ON_DISK);
    }
    if (record && returned && state === 'design-stale' && record.version === 4) {
      record = {
        ...record,
        version: 6,
        versionHash: hash(6),
        updatedAt: '2026-11-18T15:40:00.000Z',
      };
      system = structuredClone(EDITED_ON_DISK);
    }
    return applied(
      { kind: 'design-system', projectId, record, system, file },
      file === 'invalid'
        ? 'design-system.json: Line 12: tokens.spacing.3.$value: Invalid input: expected object, received string. Fix the file, then import it again.'
        : undefined,
    );
  }

  function command(
    name: string,
    payload: Record<string, unknown>,
  ): CommandResult | Promise<CommandResult> | null {
    switch (name) {
      case 'ReadDesignSystem':
        return read();
      case 'ImportDesignSystem': {
        // The probing state holds every answer back, so the list shows while it loads.
        if (state === 'design-probing') return new Promise<CommandResult>(() => {});
        const path = String(payload.path);
        const source = String(payload.source);
        if (path === 'src/styles/tokens.css')
          return applied({
            kind: 'design-system-draft',
            source,
            path,
            system: CSS_DRAFT,
            skipped: 14,
          });
        if (path === 'tailwind.config.js')
          return applied({
            kind: 'design-system-draft',
            source,
            path,
            system: CSS_DRAFT,
            skipped: 3,
          });
        if (path === 'tokens.json')
          return blocked(
            'design-file-invalid',
            'tokens.json: Line 7: tokens.color.accent.$value: Invalid input: expected string, received number.',
          );
        if (path === 'design-system.json' && record && system && file !== 'invalid')
          return applied({ kind: 'design-system-draft', source, path, system, skipped: 0 });
        return blocked('design-file-missing', `${path} is not in the project.`);
      }
      case 'ExportDesignSystem': {
        if (!record || !system)
          return blocked('design-system-not-found', 'Save a design system for this project first.');
        // The preview writes a plain stand-in for each format. The real writers run in the
        // controller, which the renderer never imports.
        const format = String(payload.format);
        const flat = flattenTokens(system.tokens);
        const css = `/* demo-shop design system, version ${record.version} */\n:root {\n${flat
          .map(
            ({ path, token }) =>
              `  --${path.replaceAll('.', '-')}: ${typeof token.$value === 'string' ? token.$value : JSON.stringify(token.$value)};`,
          )
          .join('\n')}\n}\n`;
        const json = `${JSON.stringify(system.tokens, null, 2)}\n`;
        const files =
          format === 'css-tokens'
            ? [{ path: 'tokens.css', text: css }]
            : format === 'w3c-tokens'
              ? [
                  { path: 'design.tokens.json', text: json },
                  { path: 'design-theme-dark.tokens.json', text: json },
                  { path: 'design.resolver.json', text: '{\n  "version": "2025.10"\n}\n' },
                ]
              : [{ path: `tokens.${format}.txt`, text: json }];
        return applied({
          kind: 'design-system-export',
          projectId,
          format,
          version: record.version,
          files,
        });
      }
      case 'DraftDesignSystem':
        if (state === 'design-describe-refused')
          return blocked(
            'provider-not-connected',
            'Connect a provider in Settings, then draft again.',
          );
        return applied({
          kind: 'design-system-draft',
          source: 'description',
          path: null,
          system: SAMPLE,
          skipped: 2,
        });
      case 'SaveDesignSystem': {
        const current = record?.version ?? 0;
        if (payload.expectedVersion !== current)
          return {
            outcome: 'stale-revision',
            revision: current,
            next: `The saved version is ${current}. Load it and review your changes against it.`,
          } as CommandResult;
        record = {
          projectId,
          path: String(payload.path),
          version: current + 1,
          versionHash: hash(current + 1),
          delivery: record?.delivery ?? true,
          enforcement: record?.enforcement ?? 'report',
          updatedAt: '2026-11-18T14:20:00.000Z',
        };
        system = structuredClone(payload.body as DesignSystem);
        file = 'current';
        return applied({
          kind: 'design-system-saved',
          record,
          added: [],
          changed: [],
          removed: [],
        });
      }
      case 'SetDesignSystemDelivery':
        if (!record)
          return blocked('design-system-not-found', 'Save a design system for this project first.');
        record = { ...record, delivery: payload.enabled === true };
        return { outcome: 'applied' } as CommandResult;
      case 'SetDesignEnforcement':
        if (!record)
          return blocked('design-system-not-found', 'Save a design system for this project first.');
        record = {
          ...record,
          enforcement: payload.enforcement as DesignSystemRecord['enforcement'],
        };
        return { outcome: 'applied' } as CommandResult;
      case 'RunDesignCheck':
        if (!record)
          return blocked('design-system-not-found', 'Save a design system for this project first.');
        // The running state holds its answer back, so the screenshot shows the check in flight.
        if (state === 'findings-running') return new Promise<CommandResult>(() => {});
        if (state === 'findings-error')
          return blocked(
            'copy-unreadable',
            'CrewKite could not read the copy, so the check did not run.',
          );
        if (state === 'findings-none') findings = three();
        checked = record.versionHash;
        findings = findings.map((row) => ({
          ...row,
          versionHash: record?.versionHash ?? row.versionHash,
        }));
        return findingsRead();
      case 'ReadDesignFindings':
        return findingsRead();
      case 'ReadProjectDesignFindings':
        return applied({
          kind: 'project-design-findings',
          projectId,
          findings: structuredClone(findings),
          total: findings.length,
        });
      case 'ScanDesignProject':
        if (!record || !system)
          return blocked('design-system-not-found', 'Save a design system for this project first.');
        return applied({
          kind: 'design-project-scan',
          projectId,
          commit: 'c0ffee'.padEnd(40, '0'),
          versionHash: record.versionHash,
          files: 212,
          skipped: 0,
          skippedPaths: [],
          values: SCAN_VALUES,
          total: SCAN_VALUES.length,
          // Every third token goes unread, so the sheet shows what unused looks like.
          usage: flattenTokens(system.tokens).map(({ path }, index) => ({
            path,
            variable: `--${path.replaceAll('.', '-')}`,
            reads: index % 3 === 2 ? 0 : (index * 7) % 23,
          })),
        });
      case 'ResolveDesignFinding': {
        const row = findings.find((value) => value.id === payload.findingId);
        if (!row) return blocked('design-finding-not-found', 'Run the design check again.');
        if (row.state !== 'open' && row.state !== 'sent')
          return blocked(
            'design-finding-settled',
            `This finding is ${row.state}. Run the design check again to see what is left.`,
          );
        const action = payload.action;
        findings = findings.map((value) =>
          value.id !== row.id
            ? value
            : action === 'send-to-fixer'
              ? { ...value, state: 'sent', reason: null }
              : action === 'allow-once'
                ? { ...value, state: 'allowed', reason: String(payload.reason) }
                : {
                    ...value,
                    reason: 'Draft open. This resolves when a saved version holds the value.',
                  },
        );
        return findingsRead();
      }
      default:
        return null;
    }
  }

  return {
    command,
    /** Extra files for Changes while a findings state is open. */
    changes: () => (findingsState && state !== 'findings-cap' ? changedFiles() : []),
  };
}
