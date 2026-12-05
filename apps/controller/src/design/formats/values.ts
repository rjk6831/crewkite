import type { Token, TokenGroup, TokenType } from '@crewkite/contracts';
import { bezier, dimension, duration, families, shadow } from '../import.ts';
import { NAMED_COLORS } from '../scan.ts';

// Values as the formats write them. The contract holds a color as the CSS text it was written in,
// so the text formats keep that text. The JSON formats that write a color as an object, and the
// platforms that need RGB, convert through `parseColor`.

export type ColorSpace =
  | 'srgb'
  | 'srgb-linear'
  | 'display-p3'
  | 'hsl'
  | 'hwb'
  | 'lab'
  | 'lch'
  | 'oklab'
  | 'oklch'
  | 'xyz-d65'
  | 'xyz-d50';
/** A color as the W3C format holds it. */
export type Color = { colorSpace: ColorSpace; components: [number, number, number]; alpha: number };

/**
 * The longest value text a reader parses. The longest value the contract allows, twenty font names
 * of 100 characters with every character a quote JSON escapes, comes to 4,080 characters in a
 * Sass map, so every value a writer makes reads back. The patterns below run in linear time, and
 * the bound keeps hostile text from costing more than that.
 */
export const MAX_VALUE_LENGTH = 4096;
export const TOO_LONG = `is longer than ${MAX_VALUE_LENGTH} characters, so it is not read.`;

const NUMBER = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)(%|deg|grad|rad|turn)?$/i;
const ANGLE: Record<string, number> = { '': 1, deg: 1, grad: 0.9, rad: 180 / Math.PI, turn: 360 };
// How each function reads its three components: what 100% is worth, what a plain number is worth,
// and whether the component is a hue.
type Part = { percent: number; number: number; hue?: true };
const HUE: Part = { percent: 0, number: 1, hue: true };
const PLAIN: Part = { percent: 1, number: 1 };
const UNIT: Part = { percent: 0.01, number: 1 };
const FUNCTIONS: Record<string, { space: ColorSpace; parts: [Part, Part, Part] }> = {
  rgb: {
    space: 'srgb',
    parts: Array(3).fill({ percent: 0.01, number: 1 / 255 }) as [Part, Part, Part],
  },
  hsl: { space: 'hsl', parts: [HUE, PLAIN, PLAIN] },
  hwb: { space: 'hwb', parts: [HUE, PLAIN, PLAIN] },
  lab: { space: 'lab', parts: [PLAIN, { percent: 1.25, number: 1 }, { percent: 1.25, number: 1 }] },
  lch: { space: 'lch', parts: [PLAIN, { percent: 1.5, number: 1 }, HUE] },
  oklab: {
    space: 'oklab',
    parts: [UNIT, { percent: 0.004, number: 1 }, { percent: 0.004, number: 1 }],
  },
  oklch: { space: 'oklch', parts: [UNIT, { percent: 0.004, number: 1 }, HUE] },
};
FUNCTIONS.rgba = FUNCTIONS.rgb as (typeof FUNCTIONS)[string];
FUNCTIONS.hsla = FUNCTIONS.hsl as (typeof FUNCTIONS)[string];
const PREDEFINED: Record<string, ColorSpace> = {
  srgb: 'srgb',
  'srgb-linear': 'srgb-linear',
  'display-p3': 'display-p3',
  xyz: 'xyz-d65',
  'xyz-d65': 'xyz-d65',
  'xyz-d50': 'xyz-d50',
};

function component(text: string, part: Part): number | null {
  const match = NUMBER.exec(text);
  if (!match) return null;
  const value = Number(match[1]);
  const unit = (match[2] ?? '').toLowerCase();
  if (part.hue) return unit === '%' ? null : value * (ANGLE[unit] as number);
  if (unit === '%') return value * part.percent;
  return unit === '' ? value * part.number : null;
}

/** A CSS color as its space, components and alpha. Null for text that is not one. */
export function parseColor(text: string): Color | null {
  if (text.length > MAX_VALUE_LENGTH) return null;
  const value = text.trim().toLowerCase();
  const named = value === 'transparent' ? '#00000000' : (NAMED_COLORS.get(value) ?? value);
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(named)?.[1];
  if (hex) {
    const full = hex.length <= 4 ? [...hex].map((digit) => digit + digit).join('') : hex;
    const channel = (index: number) =>
      Number.parseInt(full.slice(index * 2, index * 2 + 2), 16) / 255;
    return {
      colorSpace: 'srgb',
      components: [channel(0), channel(1), channel(2)],
      alpha: full.length === 8 ? channel(3) : 1,
    };
  }
  const call = /^([a-z-]+)\(([^()]*)\)$/.exec(value);
  if (!call) return null;
  let body = (call[2] as string).trim();
  let spec = FUNCTIONS[call[1] as string];
  if (call[1] === 'color') {
    const first = /^([a-z0-9-]+)\s+/.exec(body);
    const space = first ? PREDEFINED[first[1] as string] : undefined;
    if (!first || !space) return null;
    spec = { space, parts: [UNIT, UNIT, UNIT] };
    body = body.slice(first[0].length);
  }
  if (!spec) return null;
  let parts: string[];
  let alphaText: string | undefined;
  if (body.includes(',')) {
    parts = body.split(',').map((part) => part.trim());
    if (parts.length === 4) alphaText = parts.pop();
  } else {
    const [main = '', alpha, ...extra] = body.split('/');
    if (extra.length > 0) return null;
    parts = main.trim().split(/\s+/);
    alphaText = alpha?.trim();
  }
  if (parts.length !== 3) return null;
  const components = parts.map((part, index) => component(part, spec.parts[index] as Part)) as (
    | number
    | null
  )[];
  const alpha = alphaText === undefined ? 1 : component(alphaText, UNIT);
  if (components.some((value) => value === null) || alpha === null) return null;
  return {
    colorSpace: spec.space,
    components: components as [number, number, number],
    alpha: Math.min(1, Math.max(0, alpha)),
  };
}

const plain = (value: number) => String(Number(value.toFixed(6)) || 0);
const byte = (value: number) =>
  Math.round(Math.min(1, Math.max(0, value)) * 255)
    .toString(16)
    .padStart(2, '0');

/** sRGB as hex: six digits, or eight when the color is not opaque. */
export function hexOf([red, green, blue]: readonly number[], alpha = 1): string {
  return `#${byte(red as number)}${byte(green as number)}${byte(blue as number)}${alpha < 1 ? byte(alpha) : ''}`;
}

/** A color as CSS text: hex for sRGB inside its gamut, else the space's own function. */
export function cssColor({ colorSpace, components, alpha }: Color): string {
  const [first, second, third] = components.map(plain);
  const tail = alpha < 1 ? ` / ${plain(alpha)}` : '';
  switch (colorSpace) {
    case 'srgb':
      return components.every((value) => value >= -1e-9 && value <= 1 + 1e-9)
        ? hexOf(components, alpha)
        : `color(srgb ${first} ${second} ${third}${tail})`;
    case 'hsl':
    case 'hwb':
      return `${colorSpace}(${first} ${second}% ${third}%${tail})`;
    case 'lab':
    case 'lch':
    case 'oklab':
    case 'oklch':
      return `${colorSpace}(${first} ${second} ${third}${tail})`;
    default:
      return `color(${colorSpace} ${first} ${second} ${third}${tail})`;
  }
}

type Vector = [number, number, number];
type Matrix = [Vector, Vector, Vector];
const times = (matrix: Matrix, [x, y, z]: Vector): Vector =>
  matrix.map(([a, b, c]) => a * x + b * y + c * z) as Vector;
const encode = (value: number) => {
  const size = Math.abs(value);
  return Math.sign(value) * (size <= 0.0031308 ? 12.92 * size : 1.055 * size ** (1 / 2.4) - 0.055);
};
const decode = (value: number) => {
  const size = Math.abs(value);
  return Math.sign(value) * (size <= 0.04045 ? size / 12.92 : ((size + 0.055) / 1.055) ** 2.4);
};
// CSS Color 4: XYZ (D65) to linear sRGB, display-p3 to XYZ, and the Bradford adaptation from D50.
const XYZ_TO_RGB: Matrix = [
  [3.2409699419045226, -1.537383177570094, -0.4986107602930034],
  [-0.9692436362808796, 1.8759675015077202, 0.04155505740717559],
  [0.05563007969699366, -0.20397695888897652, 1.0569715142428786],
];
const P3_TO_XYZ: Matrix = [
  [0.4865709486482162, 0.26566769316909306, 0.1982172852343625],
  [0.2289745640697488, 0.6917385218365064, 0.079286914093745],
  [0, 0.04511338185890264, 1.043944368900976],
];
const D50_TO_D65: Matrix = [
  [0.955473421488075, -0.02309845494876471, 0.06325924320057072],
  [-0.0283697093338637, 1.0099953980813041, 0.021041441191917323],
  [0.012314014864481998, -0.020507649298898964, 1.330365926242124],
];
const D50_WHITE: Vector = [0.3457 / 0.3585, 1, (1 - 0.3457 - 0.3585) / 0.3585];

function hslToRgb(angle: number, saturation: number, lightness: number): Vector {
  const hue = ((angle % 360) + 360) % 360;
  const channel = (offset: number) => {
    const k = (offset + hue / 30) % 12;
    const a = saturation * Math.min(lightness, 1 - lightness);
    return lightness - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [channel(0), channel(8), channel(4)];
}

function labToXyzD50([lightness, a, b]: Vector): Vector {
  const kappa = 24389 / 27;
  const epsilon = 216 / 24389;
  const fy = (lightness + 16) / 116;
  const fx = fy + a / 500;
  const fz = fy - b / 200;
  const inverse = (f: number) => (f ** 3 > epsilon ? f ** 3 : (116 * f - 16) / kappa);
  const y = lightness > kappa * epsilon ? fy ** 3 : lightness / kappa;
  return [inverse(fx) * D50_WHITE[0], y, inverse(fz) * D50_WHITE[2]];
}

function oklabToLinear([lightness, a, b]: Vector): Vector {
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

const polar = ([lightness, chroma, hue]: Vector): Vector => [
  lightness,
  chroma * Math.cos((hue * Math.PI) / 180),
  chroma * Math.sin((hue * Math.PI) / 180),
];

/** The color as sRGB, each channel from 0 to 1 and clamped to the sRGB gamut. */
export function srgbOf(color: Color): Vector {
  const [a, b, c] = color.components;
  let linear: Vector | undefined;
  let rgb: Vector | undefined;
  switch (color.colorSpace) {
    case 'srgb':
      rgb = [a, b, c];
      break;
    case 'srgb-linear':
      linear = [a, b, c];
      break;
    case 'hsl':
      rgb = hslToRgb(a, b / 100, c / 100);
      break;
    case 'hwb': {
      const white = b / 100;
      const black = c / 100;
      if (white + black >= 1) {
        const gray = white / (white + black);
        rgb = [gray, gray, gray];
      } else
        rgb = hslToRgb(a, 1, 0.5).map((value) => value * (1 - white - black) + white) as Vector;
      break;
    }
    case 'display-p3':
      linear = times(XYZ_TO_RGB, times(P3_TO_XYZ, [decode(a), decode(b), decode(c)]));
      break;
    case 'xyz-d65':
      linear = times(XYZ_TO_RGB, [a, b, c]);
      break;
    case 'xyz-d50':
      linear = times(XYZ_TO_RGB, times(D50_TO_D65, [a, b, c]));
      break;
    case 'lab':
      linear = times(XYZ_TO_RGB, times(D50_TO_D65, labToXyzD50([a, b, c])));
      break;
    case 'lch':
      linear = times(XYZ_TO_RGB, times(D50_TO_D65, labToXyzD50(polar([a, b, c]))));
      break;
    case 'oklab':
      linear = oklabToLinear([a, b, c]);
      break;
    case 'oklch':
      linear = oklabToLinear(polar([a, b, c]));
      break;
  }
  const out = rgb ?? (linear as Vector).map(encode);
  return out.map((value) => Math.min(1, Math.max(0, value))) as Vector;
}

// Tokens as CSS text, the form every text format writes.

/** The number each W3C weight keyword stands for. CSS names only some of them. */
export const WEIGHTS: Record<string, number> = {
  thin: 100,
  hairline: 100,
  'extra-light': 200,
  'ultra-light': 200,
  light: 300,
  normal: 400,
  regular: 400,
  book: 400,
  medium: 500,
  'semi-bold': 600,
  'demi-bold': 600,
  bold: 700,
  'extra-bold': 800,
  'ultra-bold': 800,
  black: 900,
  heavy: 900,
  'extra-black': 950,
  'ultra-black': 950,
};
export const weightOf = (value: number | string) =>
  typeof value === 'number' ? value : (WEIGHTS[value] ?? 400);

export const sizeText = (size: { value: number; unit: string }) => `${size.value}${size.unit}`;

/** A family list as CSS writes it. A name that is one identifier goes unquoted. */
export function familyText(value: string | readonly string[]): string {
  return (typeof value === 'string' ? [value] : value)
    .map((name) => (/^-?[A-Za-z_][A-Za-z0-9_-]*$/.test(name) ? name : JSON.stringify(name)))
    .join(', ');
}

type ShadowLayer = Extract<Token, { $type: 'shadow' }>['$value'] extends infer V
  ? V extends readonly (infer L)[]
    ? L
    : V
  : never;
export const shadowLayers = (token: Extract<Token, { $type: 'shadow' }>) =>
  (Array.isArray(token.$value) ? token.$value : [token.$value]) as ShadowLayer[];

/** A plain token as the CSS text a custom property would hold. */
export function cssText(token: Token): string {
  switch (token.$type) {
    case 'color':
      return token.$value;
    case 'dimension':
    case 'duration':
      return sizeText(token.$value);
    case 'fontFamily':
      return familyText(token.$value);
    case 'fontWeight':
      return String(weightOf(token.$value));
    case 'number':
      return String(token.$value);
    case 'cubicBezier':
      return `cubic-bezier(${token.$value.join(', ')})`;
    case 'shadow':
      return shadowLayers(token)
        .map((layer) =>
          [
            layer.inset ? 'inset' : '',
            sizeText(layer.offsetX),
            sizeText(layer.offsetY),
            sizeText(layer.blur),
            sizeText(layer.spread),
            layer.color,
          ]
            .filter(Boolean)
            .join(' '),
        )
        .join(', ');
  }
}

/**
 * A plain token as text a stylesheet can hold, or undefined for a color CrewKite cannot read. The
 * contract takes any one line as a color, and text that is not one could close a rule or a comment.
 */
export function writableCss(token: Token): string | undefined {
  const colors =
    token.$type === 'color'
      ? [token.$value]
      : token.$type === 'shadow'
        ? shadowLayers(token).map((layer) => layer.color)
        : [];
  return colors.every((color) => parseColor(color)) ? cssText(token) : undefined;
}

/** A W3C weight keyword the CSS formats write as its number, which a reader cannot get back. */
export const isWeightKeyword = (token: Token) =>
  token.$type === 'fontWeight' && typeof token.$value === 'string';

// Text from the design system inside another language's comment or string. Each keeps the text
// from closing what holds it. Contract text holds no control characters, so no line breaks either.

/** A CSS comment. CSS comments do not nest, so only the closing mark matters. */
export const cssComment = (text: string) => `/* ${text.replaceAll('*/', '* /')} */`;
/** Text for a block comment in a language where comments nest, as Kotlin's and Swift's do. */
export const blockText = (text: string) => text.replaceAll('/*', '/ *').replaceAll('*/', '* /');
/** An XML comment, which holds no two hyphens in a row. */
export const xmlComment = (text: string) => `<!-- ${text.replace(/-(?=-)/g, '- ')} -->`;
/** A Kotlin string literal, where `$` would start a template. */
export const kotlinString = (text: string) => JSON.stringify(text).replaceAll('$', '\\$');
/** A Swift string literal. JSON's escapes for quotes and backslashes are Swift's too. */
export const swiftString = (text: string) => JSON.stringify(text);
/** Sass text, where `#{` would start interpolation, inside a quoted string as well. */
export const sassText = (text: string) => text.replaceAll('#{', '#\\{');

/** Pixels in a rem, for the platforms and tools that take no rem. */
export const PX_PER_REM = 16;
/** A number as code writes it: at most four decimals, and never -0. */
export const decimal = (value: number) => String(Number(value.toFixed(4)) || 0);
/** A size in points or dp, a rem at 16 pixels. */
export const points = (size: { value: number; unit: string }) =>
  decimal(size.unit === 'rem' ? size.value * PX_PER_REM : size.value);

/** A value read from text: the token, or why it was not read. `repaired` says what was changed. */
export type Parsed = { token: Token; repaired?: string } | { reason: string };

export const COMPUTED = 'computes its value. CrewKite keeps plain values and references.';

/**
 * CSS text as a token of `group`. `type` comes from a format that states it, such as Tailwind's
 * namespaces. Without it, a number in the type group is a weight when its name says weight, and
 * any other text there that is not a size or a number is a family list.
 */
export function readCssValue(
  group: TokenGroup,
  name: string,
  text: string,
  type?: TokenType,
): Parsed {
  const value = text.trim();
  if (!value) return { reason: 'has no value.' };
  if (value.length > MAX_VALUE_LENGTH) return { reason: TOO_LONG };
  if (/\b(?:var|calc|env|color-mix|light-dark|min|max|clamp)\(/i.test(value))
    return { reason: COMPUTED };
  switch (group) {
    case 'color':
      return parseColor(value)
        ? { token: { $type: 'color', $value: value } }
        : { reason: `is not a color CrewKite can read: ${value}.` };
    case 'spacing':
    case 'radius': {
      const size = dimension(value);
      return size
        ? { token: { $type: 'dimension', $value: size } }
        : { reason: `is not a size in px or rem: ${value}.` };
    }
    case 'shadow': {
      const layers = shadow(value);
      return layers
        ? { token: { $type: 'shadow', $value: layers } as Token }
        : { reason: `is not a shadow of offsets, blur, spread and one color: ${value}.` };
    }
    case 'motion': {
      const time = type !== 'cubicBezier' ? duration(value) : undefined;
      if (time) return { token: { $type: 'duration', $value: time } };
      const curve = type !== 'duration' ? bezier(value) : undefined;
      if (curve)
        return {
          token: { $type: 'cubicBezier', $value: curve } as Token,
          ...(/^cubic-bezier\(/i.test(value)
            ? {}
            : { repaired: `the keyword ${value} reads as cubic-bezier(${curve.join(', ')}).` }),
        };
      return { reason: `is neither a duration nor a cubic-bezier() curve: ${value}.` };
    }
    case 'type': {
      const size = dimension(value);
      const number = /^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value) ? Number(value) : undefined;
      const weighty = type === 'fontWeight' || (type === undefined && /weight/i.test(name));
      if (size && number === undefined) return { token: { $type: 'dimension', $value: size } };
      if (number !== undefined)
        return weighty
          ? { token: { $type: 'fontWeight', $value: number } }
          : type === 'dimension' && size
            ? { token: { $type: 'dimension', $value: size } }
            : { token: { $type: 'number', $value: number } };
      if (weighty) {
        const keyword = value.toLowerCase();
        return Object.hasOwn(WEIGHTS, keyword)
          ? { token: { $type: 'fontWeight', $value: keyword } as Token }
          : { reason: `is not a font weight: ${value}.` };
      }
      if (type !== undefined && type !== 'fontFamily')
        return { reason: `is not a ${type} value: ${value}.` };
      return { token: { $type: 'fontFamily', $value: families(value) } as Token };
    }
  }
}

// Names.

/** A token path as a CSS name: `color.brand.500` is `color-brand-500`. Usage counting reads it. */
export const dashed = (path: string) => path.replaceAll('.', '-');

/** A token path as an identifier: `color.brand.500` is `colorBrand500`, or `ColorBrand500`. */
export function camel(path: string, upper = false): string {
  const words = path.split(/[.\-_]+/).filter(Boolean);
  const joined = words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join('');
  return upper ? joined : joined.charAt(0).toLowerCase() + joined.slice(1);
}
