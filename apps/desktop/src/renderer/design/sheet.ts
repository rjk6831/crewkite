import {
  canonicalJson,
  type DesignTokens,
  type DesignTokenUsage,
  flattenTokens,
  isReferenceToken,
  type ModeSelection,
  type ModifierName,
  ModifierNameSchema,
  referencePath,
  resolveTokens,
  type Token,
  type TokenGroup,
  type TokenSource,
  type TokenTier,
  tokenTiers,
} from '@crewkite/contracts';
import { valueText } from './model.ts';

// What the token sheet draws: every token with its tier, its chain in the picked modes, its value
// and its uses. The contracts package resolves the references; this file only decides what each
// specimen says and which ones a filter keeps.

export type SheetEntry = {
  path: string;
  group: TokenGroup;
  /** The path below its group, such as `blue.600`. */
  name: string;
  tier: TokenTier;
  /** The paths the value passes through in the picked modes, nearest first. */
  chain: string[];
  value: Token;
  /** The value as the sheet prints it. */
  text: string;
  /** The CSS variable the project reads, or the name a build would write. */
  variable: string;
  /** var() reads in the project's committed style files. Null before a scan. */
  reads: number | null;
  sources: DesignTokenUsage['sources'];
  /** Tokens that refer to this one, in the base tokens or in any mode. */
  referrers: string[];
  /** Reads and referrers together. Null before a scan, so nothing is called unused on a guess. */
  uses: number | null;
  /** The picked modes give a value the default modes do not. */
  moved: boolean;
};

const isDefault = (selection: ModeSelection) =>
  Object.values(selection).every((context) => context === undefined);

/**
 * Every token in file order, drawn for one combination of modes. A token whose value differs from
 * the default modes is marked moved. A reference written in any mode counts as a use of its
 * target, so a primitive only the dark theme reads is still in use. Throws as `tokenTiers` does
 * when the tokens do not resolve.
 */
export function sheetEntries(
  source: TokenSource,
  selection: ModeSelection,
  usage: readonly DesignTokenUsage[] | null,
): SheetEntry[] {
  const tiers = tokenTiers(source, selection);
  const values = resolveTokens(source, selection);
  const base = isDefault(selection) ? values : resolveTokens(source, {});
  const reads = new Map(usage?.map((row) => [row.path, row] as const));
  const referrers = new Map<string, string[]>();
  const written: Partial<DesignTokens>[] = [
    source.tokens,
    ...Object.values(source.modifiers ?? {}).flatMap((modifier) =>
      Object.values(modifier?.contexts ?? {}),
    ),
  ];
  // Schema 1 holds braces as plain text, so nothing there refers to anything.
  if (source.schema !== 1)
    for (const tokens of written)
      for (const { path, token } of flattenTokens(tokens))
        if (isReferenceToken(token)) {
          const target = referencePath(token.$value as string);
          const list = referrers.get(target) ?? [];
          if (!list.includes(path)) referrers.set(target, [...list, path]);
        }
  return tiers.map(({ path, tier, chain }) => {
    const group = path.slice(0, path.indexOf('.')) as TokenGroup;
    const name = path.slice(group.length + 1);
    const value = (values[group] as Record<string, Token>)[name] as Token;
    const was = (base[group] as Record<string, Token>)[name] as Token;
    const read = reads.get(path);
    const refs = referrers.get(path) ?? [];
    return {
      path,
      group,
      name,
      tier,
      chain,
      value,
      text: valueText(value),
      variable: read?.variable ?? `--${path.replaceAll('.', '-')}`,
      reads: read ? read.reads : null,
      sources: read?.sources,
      referrers: refs,
      uses: read ? read.reads + refs.length : null,
      moved: canonicalJson(value.$value) !== canonicalJson(was.$value),
    };
  });
}

/** The tier filter: one tier, or every tier. */
export type TierFilter = TokenTier | 'all';

/**
 * The entries one tier holds whose path, value, variable or chain holds the text, case aside.
 * 'all' keeps every tier.
 */
export function filterEntries(
  entries: readonly SheetEntry[],
  tier: TierFilter,
  text: string,
): SheetEntry[] {
  const wanted = text.trim().toLowerCase();
  return entries.filter(
    (entry) =>
      (tier === 'all' || entry.tier === tier) &&
      (!wanted ||
        [entry.path, entry.text, entry.variable, ...entry.chain].some((part) =>
          part.toLowerCase().includes(wanted),
        )),
  );
}

/** One modifier the system declares, in the order modifiers apply. */
export type ModeRow = {
  name: ModifierName;
  default: string;
  contexts: string[];
  /** How many tokens its contexts set, each counted once. */
  sets: number;
};
export function modeRows(source: Pick<TokenSource, 'modifiers'>): ModeRow[] {
  return ModifierNameSchema.options.flatMap((name) => {
    const modifier = source.modifiers?.[name];
    if (!modifier) return [];
    const paths = new Set(
      Object.values(modifier.contexts).flatMap((tokens) =>
        flattenTokens(tokens).map(({ path }) => path),
      ),
    );
    return [
      {
        name,
        default: modifier.default,
        contexts: Object.keys(modifier.contexts),
        sets: paths.size,
      },
    ];
  });
}

/** A context as the switch words it: `high contrast`, `reduced motion`, `dark`, a brand's name. */
export const contextWord = (name: ModifierName, context: string) =>
  name === 'contrast' || name === 'motion' ? `${context} ${name}` : context;

/** The picked combination in words, every modifier included, such as `Main, dark, high contrast`. */
export function modeLabel(rows: readonly ModeRow[], selection: ModeSelection): string {
  const words = rows.map((row) => contextWord(row.name, selection[row.name] ?? row.default));
  const text = words.join(', ');
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

/** The color primitives as ramps: one per parent path, its steps in file order. */
export function ramps(entries: readonly SheetEntry[]): { name: string; steps: SheetEntry[] }[] {
  const out = new Map<string, SheetEntry[]>();
  for (const entry of entries) {
    const parent = entry.name.includes('.') ? entry.name.slice(0, entry.name.lastIndexOf('.')) : '';
    out.set(parent, [...(out.get(parent) ?? []), entry]);
  }
  return [...out].map(([name, steps]) => ({ name, steps }));
}

/** The selection as a system can draw it: a context it does not have falls back to the default. */
export function pickedModes(rows: readonly ModeRow[], selection: ModeSelection): ModeSelection {
  const picked: ModeSelection = {};
  for (const row of rows) {
    const context = selection[row.name];
    if (context && row.contexts.includes(context)) picked[row.name] = context;
  }
  return picked;
}

/** What the sheet draws: the entries, the modes it drew them in, and whether they are the saved ones. */
export type Sheet = {
  source: TokenSource;
  rows: ModeRow[];
  /** The selection as drawn. A context the system no longer has falls back to its default. */
  picked: ModeSelection;
  entries: SheetEntry[];
  /** The draft did not resolve, so these are the saved version's tokens. */
  saved: boolean;
};

/**
 * The sheet for the draft in the picked modes. A draft with a reference that does not resolve has
 * nothing to draw, so the saved version draws in its place and the editor names the problem. Null
 * when neither resolves.
 */
export function drawSheet(
  draft: TokenSource,
  saved: TokenSource,
  selection: ModeSelection,
  usage: readonly DesignTokenUsage[] | null,
): Sheet | null {
  const draw = (source: TokenSource, isSaved: boolean): Sheet => {
    const rows = modeRows(source);
    const picked = pickedModes(rows, selection);
    return { source, rows, picked, entries: sheetEntries(source, picked, usage), saved: isSaved };
  };
  try {
    return draw(draft, false);
  } catch {
    try {
      return draw(saved, true);
    } catch {
      return null;
    }
  }
}
