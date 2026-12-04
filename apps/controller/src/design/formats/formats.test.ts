import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DESIGN_READ_FORMATS,
  type DesignFormat,
  type DesignToken,
  flattenTokens,
  isReference,
  nestTokens,
  type TokenSource,
} from '@crewkite/contracts';
import { type FormatFile, importFormat, readFormat, writeFormat } from './index.ts';
import { GENERATED } from './model.ts';

const px = (value: number) => ({ value, unit: 'px' as const });
const color = (value: string, $description?: string) => ({
  $type: 'color' as const,
  $value: value,
  ...($description ? { $description } : {}),
});

/**
 * A small system with nesting, references, descriptions and every modifier. Density's default is
 * its second context, motion.slow is in ms, color.vivid is outside sRGB, and type.emphasis is a
 * weight whose name does not say so. Each is a place a format can lose something on the way back.
 * type.family.stack and shadow.layered are the longest values the contract allows: twenty names
 * of 100 quotes, which a writer escapes, and eight layers. Twelve brands and every mode make 17
 * files in the formats that write a file per context.
 */
const fixture: TokenSource = {
  tokens: {
    color: {
      blue: { '600': color('#2563eb', 'Brand blue.') },
      gray: { '50': color('#f9fafb'), '900': color('#111827') },
      vivid: color('color(display-p3 0 1 0)'),
      background: color('{color.gray.50}'),
      foreground: color('{color.gray.900}'),
      primary: color('{color.blue.600}', 'Links and primary actions.'),
    },
    type: {
      family: {
        body: { $type: 'fontFamily', $value: ['Inter', 'sans-serif'] },
        stack: {
          $type: 'fontFamily',
          $value: Array.from({ length: 20 }, () => '"'.repeat(100)),
        },
      },
      weight: {
        bold: { $type: 'fontWeight', $value: 600 },
        medium: { $type: 'fontWeight', $value: 'medium' },
      },
      emphasis: { $type: 'fontWeight', $value: 700 },
      size: { body: { $type: 'dimension', $value: px(16) } },
      leading: { body: { $type: 'number', $value: 1.5 } },
    },
    spacing: {
      '4': { $type: 'dimension', $value: px(16) },
      gap: { $type: 'dimension', $value: '{spacing.4}' },
    },
    radius: { lg: { $type: 'dimension', $value: { value: 0.5, unit: 'rem' } } },
    shadow: {
      raised: {
        $type: 'shadow',
        $value: { color: '#00000033', offsetX: px(0), offsetY: px(2), blur: px(8), spread: px(0) },
      },
      layered: {
        $type: 'shadow',
        $value: Array.from({ length: 8 }, (_, index) => ({
          color: `#0${index}0${index}0${index}40`,
          offsetX: px(-index - 0.125),
          offsetY: px(index + 0.0625),
          blur: px(index * 4.5),
          spread: px(-0.0078125),
          ...(index % 2 === 0 ? { inset: true } : {}),
        })),
      },
    },
    motion: {
      fast: { $type: 'duration', $value: { value: 0.15, unit: 's' } },
      slow: { $type: 'duration', $value: { value: 300, unit: 'ms' } },
      ease: { $type: 'cubicBezier', $value: [0.2, 0, 0, 1] },
    },
  },
  modifiers: {
    brand: {
      default: 'b0',
      contexts: Object.fromEntries(
        Array.from({ length: 12 }, (_, index) => [
          `b${index}`,
          index === 0 ? {} : { color: { blue: { '600': color(`#00000${index.toString(16)}`) } } },
        ]),
      ),
    },
    theme: {
      default: 'light',
      contexts: {
        light: {},
        dark: {
          color: { background: color('{color.gray.900}'), foreground: color('{color.gray.50}') },
        },
      },
    },
    contrast: {
      default: 'default',
      contexts: { default: {}, high: { color: { foreground: color('#000000') } } },
    },
    density: {
      default: 'compact',
      contexts: {
        comfortable: { spacing: { '4': { $type: 'dimension', $value: px(20) } } },
        compact: {},
      },
    },
    motion: {
      default: 'full',
      contexts: {
        full: {},
        reduced: { motion: { fast: { $type: 'duration', $value: { value: 0, unit: 's' } } } },
      },
    },
  },
};

/** The fixture as a format with flat names holds it: `color.blue.600` becomes `color.blue-600`. */
function flattened(source: TokenSource): TokenSource {
  const name = (path: string) =>
    path.replace(/^(\w+)\.(.+)$/, (_, group, rest) => `${group}.${rest.replaceAll('.', '-')}`);
  const tree = (tokens: Partial<TokenSource['tokens']>) =>
    nestTokens(
      flattenTokens(tokens).map((item) => ({
        ...item,
        path: name(item.path),
        token: isReference(item.token.$value)
          ? ({
              ...item.token,
              $value: `{${name(String(item.token.$value).slice(1, -1))}}`,
            } as DesignToken)
          : item.token,
      })),
    );
  return {
    tokens: tree(source.tokens),
    modifiers: Object.fromEntries(
      Object.entries(source.modifiers ?? {}).map(([modifier, { default: first, contexts }]) => [
        modifier,
        {
          default: first,
          contexts: Object.fromEntries(
            Object.entries(contexts).map(([context, overrides]) => [
              context,
              Object.fromEntries(
                Object.entries(tree(overrides)).filter(([, group]) => Object.keys(group).length),
              ),
            ]),
          ),
        },
      ]),
    ),
  };
}

// Claim: each format CrewKite reads gives back what its writer wrote, up to the loss the table
// names. A loss not in the table is a bug in the writer or the reader. The largest export twelve
// brands allow reads back too, so CrewKite can always import what it exported.
test('every readable format round trips a system with references, nesting and every modifier', () => {
  const flat = flattened(fixture);
  const shadcn: TokenSource = {
    tokens: {
      color: {
        background: color('#f9fafb'),
        foreground: color('#111827'),
        primary: color('#2563eb', 'Links and primary actions.'),
      },
      type: {},
      spacing: {},
      radius: { lg: { $type: 'dimension', $value: { value: 0.5, unit: 'rem' } } },
      shadow: {},
      motion: {},
    },
    modifiers: {
      theme: {
        default: 'light',
        contexts: {
          light: {},
          dark: { color: { background: color('#111827'), foreground: color('#f9fafb') } },
        },
      },
    },
  };
  const cases: [DesignFormat, string, TokenSource][] = [
    ['w3c-tokens', 'none', fixture],
    ['css-tokens', 'nested names flatten to dashes', flat],
    ['tailwind-theme', 'nested names flatten to dashes', flat],
    ['figma-variables', 'none', fixture],
    ['tokens-studio', 'none', fixture],
    ['style-dictionary', 'none', fixture],
    ['shadcn-theme', 'all but shadcn/ui colors, radius and theme, and references', shadcn],
    ['sass-variables', 'nested names flatten to dashes', flat],
  ];
  assert.deepEqual(
    cases.map(([format]) => format),
    [...DESIGN_READ_FORMATS],
  );
  for (const [format, loss, expected] of cases) {
    const read = readFormat(format, writeFormat(format, fixture));
    assert.ok(!('refused' in read), `${format}: ${'refused' in read ? read.refused : ''}`);
    assert.deepEqual(read.source, expected, `${format} loses ${loss}`);
    assert.deepEqual(read.skipped, [], format);
  }
  // The W3C writer gives each context that holds values a file of its own. With twelve brands and
  // a value in every context it writes 22, its largest export.
  const fullest: TokenSource = {
    ...fixture,
    modifiers: Object.fromEntries(
      Object.entries(fixture.modifiers ?? {}).map(([name, modifier]) => [
        name,
        {
          ...modifier,
          contexts: Object.fromEntries(
            Object.entries(modifier.contexts).map(([context, overrides]) => [
              context,
              Object.keys(overrides).length > 0
                ? overrides
                : { color: { vivid: color('#ffffff') } },
            ]),
          ),
        },
      ]),
    ),
  };
  const files = writeFormat('w3c-tokens', fullest);
  const read = readFormat('w3c-tokens', files);
  assert.deepEqual([files.length, 'refused' in read ? read.refused : read.source], [22, fullest]);
});

// Claim: a reader refuses what it cannot represent and says why in plain words. It never guesses.
test('each reader refuses malformed input with the reason', () => {
  const file = (path: string, text: string): FormatFile => ({ path, text });
  const cases: [
    DesignFormat,
    FormatFile[],
    'design-file-invalid' | 'design-import-empty',
    RegExp,
  ][] = [
    [
      'w3c-tokens',
      [file('design.tokens.json', '{\n  "color": {\n    "ink": { "$value": "#111" },\n  }\n}')],
      'design-file-invalid',
      /^design\.tokens\.json: line 4 is not valid JSON\.$/,
    ],
    [
      'css-tokens',
      [file('tokens.css', ':root { --color-ink: #111;')],
      'design-file-invalid',
      /^tokens\.css: The rule :root never closes\.$/,
    ],
    [
      'tailwind-theme',
      [file('tailwind.config.js', 'module.exports = { content: [] };')],
      'design-file-invalid',
      /no @theme block and no Tailwind config theme/,
    ],
    [
      'figma-variables',
      [file('Dark.tokens.json', '{ "color": { "ink": { "$type": "color", "$value": "#111" } } }')],
      'design-file-invalid',
      /None of the files is the default mode/,
    ],
    [
      'tokens-studio',
      [
        file(
          'tokens.json',
          '{ "global": { "spacing": { "lg": { "value": "{spacing.base} * 2", "type": "spacing" } } } }',
        ),
      ],
      'design-import-empty',
      /spacing\.lg: computes its value\. CrewKite keeps plain values and references\.$/,
    ],
    [
      'style-dictionary',
      [file('tokens.theme-dark.json', '{ "color": { "ink": { "value": "#111" } } }')],
      'design-file-invalid',
      /Every file is a mode\. Add the base file/,
    ],
    [
      'shadcn-theme',
      [file('globals.css', '@layer base { .card { color: red; } }')],
      'design-file-invalid',
      /no :root rule with shadcn\/ui variables/,
    ],
    [
      'sass-variables',
      [file('_tokens.scss', '$color-ink: #111;\n$mode-theme-dark: ("color-ink": #fff;')],
      'design-file-invalid',
      /The parenthesis opened on line 2 never closes\.$/,
    ],
  ];
  assert.deepEqual(
    cases.map(([format]) => format),
    [...DESIGN_READ_FORMATS],
  );
  for (const [format, files, refused, reason] of cases) {
    const result = importFormat(format, files);
    assert.ok('refused' in result, format);
    assert.equal(result.refused, refused, format);
    assert.match(result.next, reason, format);
  }
});

// Claim: a format that is code gives a project code it can compile as it stands: a reference
// where the language can hold one, else the resolved value naming its token, and each context
// that changes a value as its own block. A value the platform cannot hold is left out with a note,
// and so is every token whose references lead to it, so no name is used and never declared.
test('each code format writes a small system as its platform expects', () => {
  const tiny: TokenSource = {
    tokens: {
      color: {
        ink: color('#111827'),
        paper: color('#ffffff'),
        text: color('{color.ink}', 'Body text.'),
        mix: color('color-mix(in srgb, red, blue)'),
        tint: color('{color.mix}'),
        wash: color('{color.tint}'),
      },
      type: {},
      spacing: { sm: { $type: 'dimension', $value: { value: 0.5, unit: 'rem' } } },
      radius: {},
      shadow: {},
      motion: {},
    },
    modifiers: {
      theme: {
        default: 'light',
        contexts: { light: {}, dark: { color: { text: color('{color.paper}') } } },
      },
    },
  };
  const lines = (...text: string[]) => `${text.join('\n')}\n`;
  const xml = (...body: string[]) =>
    lines('<?xml version="1.0" encoding="utf-8"?>', '<resources>', ...body, '</resources>');
  const left = (prefix: string, unread: string) => [
    `${prefix}color.mix is left out: color-mix(in srgb, red, blue) ${unread}`,
    `${prefix}color.tint is left out: it refers to color.mix, which is left out.`,
    `${prefix}color.wash is left out: it refers to color.tint, which is left out.`,
  ];
  const object = (name: string, value: string, refers: string) => [
    `export const ${name} = {`,
    '  color: {',
    '    ink: "#111827",',
    '    paper: "#ffffff",',
    '    /** Body text. */',
    `    text: "${value}", // {${refers}}`,
    '    mix: "color-mix(in srgb, red, blue)",',
    '    tint: "color-mix(in srgb, red, blue)", // {color.mix}',
    '    wash: "color-mix(in srgb, red, blue)", // {color.tint}',
    '  },',
    '  spacing: {',
    '    sm: "0.5rem",',
    '  },',
    '} as const;',
  ];
  const cases: [DesignFormat, FormatFile[]][] = [
    [
      'typescript',
      [
        {
          path: 'tokens.ts',
          text: lines(
            GENERATED,
            '',
            '/** The default modes. */',
            ...object('tokens', '#111827', 'color.ink'),
            '',
            '/** theme dark, every other mode at its default. */',
            ...object('themeDark', '#ffffff', 'color.paper'),
            '',
            'export type Tokens = typeof tokens;',
          ),
        },
      ],
    ],
    [
      'swift',
      [
        {
          path: 'DesignTokens.swift',
          text: lines(
            GENERATED,
            '',
            'import SwiftUI',
            '',
            'public enum DesignTokens {',
            '    public static let colorInk = Color(.sRGB, red: 0.0667, green: 0.0941, blue: 0.1529, opacity: 1)',
            '    public static let colorPaper = Color(.sRGB, red: 1, green: 1, blue: 1, opacity: 1)',
            '    /// Body text.',
            '    public static let colorText = colorInk',
            ...left('    // ', 'has no Swift value.'),
            '    public static let spacingSm: CGFloat = 8',
            '',
            '    public enum ThemeDark {',
            '        /// Body text.',
            '        public static let colorText = Color(.sRGB, red: 1, green: 1, blue: 1, opacity: 1) // {color.paper}',
            '    }',
            '}',
          ),
        },
      ],
    ],
    [
      'android',
      [
        {
          path: 'DesignTokens.kt',
          text: lines(
            GENERATED,
            '',
            'import androidx.compose.ui.graphics.Color',
            'import androidx.compose.ui.unit.dp',
            '',
            'object DesignTokens {',
            '    val ColorInk = Color(0xFF111827)',
            '    val ColorPaper = Color(0xFFFFFFFF)',
            '    /** Body text. */',
            '    val ColorText get() = ColorInk',
            ...left('    // ', 'has no Compose value.'),
            '    val SpacingSm = 8.dp',
            '',
            '    object ModeThemeDark {',
            '        /** Body text. */',
            '        val ColorText = Color(0xFFFFFFFF) // {color.paper}',
            '    }',
            '}',
          ),
        },
        {
          path: 'res/values/colors.xml',
          text: xml(
            '    <color name="color_ink">#FF111827</color>',
            '    <color name="color_paper">#FFFFFFFF</color>',
            '    <!-- Body text. -->',
            '    <color name="color_text">@color/color_ink</color>',
            ...left('    <!-- ', 'has no Android value.').map((line) => `${line} -->`),
          ),
        },
        {
          path: 'res/values-night/colors.xml',
          text: xml('    <color name="color_text">@color/color_paper</color>'),
        },
        {
          path: 'res/values/dimens.xml',
          text: xml('    <dimen name="spacing_sm">8dp</dimen>'),
        },
      ],
    ],
    [
      'sass-variables',
      [
        {
          path: '_tokens.scss',
          text: lines(
            ...left('// ', 'is not a color CrewKite reads.'),
            '',
            '$color-ink: #111827;',
            '$color-paper: #ffffff;',
            '// Body text.',
            '$color-text: $color-ink;',
            '$spacing-sm: 0.5rem;',
            '',
            '$mode-theme-light: ();',
            '',
            '$mode-theme-dark: (',
            "  'color-text': $color-paper,",
            ');',
          ),
        },
      ],
    ],
  ];
  for (const [format, files] of cases) assert.deepEqual(writeFormat(format, tiny), files, format);
});

// Claim: the gaps Figma's own export leaves are repaired on read, and every repair is reported.
test('a Figma export with its known gaps reads whole, with one note per repair', () => {
  const exported = {
    color: {
      accent: {
        $type: 'color',
        $value: { colorSpace: 'srgb', components: [0, 0.4, 1], alpha: 1 },
        $extensions: { 'com.figma': { description: 'Links.' } },
      },
      link: { $type: 'color', $value: '{Primitives.color.accent}' },
      focus: {
        $type: 'color',
        $value: '#000000',
        $extensions: {
          'com.figma.aliasData': {
            targetVariableName: 'color/accent',
            targetVariableSetName: 'Primitives',
          },
        },
      },
    },
    spacing: { sm: { $type: 'number', $value: 8 } },
  };
  const read = readFormat('figma-variables', [
    { path: 'default.tokens.json', text: JSON.stringify(exported) },
  ]);
  assert.ok(!('refused' in read));
  assert.deepEqual(read.source.tokens, {
    color: {
      accent: color('#0066ff', 'Links.'),
      link: color('{color.accent}'),
      focus: color('{color.accent}'),
    },
    type: {},
    spacing: { sm: { $type: 'dimension', $value: px(8) } },
    radius: {},
    shadow: {},
    motion: {},
  });
  assert.deepEqual(read.skipped, []);
  assert.deepEqual(
    read.repaired.map(
      ({ path, reason }) => `${path.replace('default.tokens.json: ', '')}: ${reason}`,
    ),
    [
      'color.accent: The description comes from $extensions, where the export put it.',
      'color.accent: The color has no hex, so it is read from its components.',
      "color.link: Refers to {color.accent}. The export wrote the collection's name in front.",
      'color.focus: Refers to {color.accent} in Primitives, from com.figma.aliasData.',
      'spacing.sm: 8 has no unit, and a size in spacing reads as px.',
    ],
  );
});
