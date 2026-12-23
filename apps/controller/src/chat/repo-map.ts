import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { moveOver } from '@crewkite/client/private-path';
import type { ChatPlanSlice } from '@crewkite/contracts';
import { z } from 'zod';
import {
  localEvidenceBytes,
  localSliceFileBytes,
  localSliceSourceBytes,
} from '../providers/local/budget.ts';
import { readScratchFile, scratchPath } from './local-tools.ts';

// A compact outline of the project for models with a small context window: one line per file,
// one line per exported symbol, most-imported files first. Per-language regexes keep it free of
// parser dependencies. They miss some declarations, and a missed symbol costs the model one
// search call.

export type RepoMapInput = Readonly<{
  base: string;
  files: readonly { path: string; bytes: number }[];
  /** Reads a listed file. The caller confines paths to its own tree. */
  read(path: string): string;
  budgetTokens: number;
}>;
export type RepoMap = Readonly<{
  base: string;
  text: string;
  tokens: number;
  shown: number;
  omitted: number;
}>;
/** One file and its symbol lines, already ranked. Cached per base; the budget cut is cheap. */
export type RepoOutline = readonly (readonly string[])[];

const SOURCE_BYTES = 200 * 1024;
const SIGNATURE_CHARS = 100;
const SYMBOLS_PER_FILE = 24;
const CHARS_PER_TOKEN = 4;
const CACHE_VERSION = 2;

export const estimateTokens = (text: string) => Math.ceil(text.length / CHARS_PER_TOKEN);

// Each rule matches one top-level declaration line. `kind` and `name` are named groups.
const js = [
  /^(?:(?<exported>export)\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?<kind>function\*?|class|interface|type|const|let|var|enum|namespace)\s+(?<name>[A-Za-z_$][\w$]*)/d,
  /^(?<kind>test|it|describe)\(\s*(?<quote>['"])(?<name>.+?)\k<quote>/d,
];
const RULES: Record<string, readonly RegExp[]> = {
  ts: js,
  tsx: js,
  mts: js,
  cts: js,
  js,
  mjs: js,
  // A leading underscore marks a private name in Python, so the name must start with a letter.
  py: [/^(?:async\s+)?(?<kind>def|class)\s+(?<name>[A-Za-z]\w*)/d],
  go: [
    /^(?<kind>func)\s+(?:\([^)]*\)\s*)?(?<name>[A-Z]\w*)/d,
    /^(?<kind>type|var|const)\s+(?<name>[A-Z]\w*)/d,
  ],
  rs: [
    /^pub(?:\([^)]*\))?\s+(?:(?:async|unsafe|const|extern\s+"[^"]*")\s+)*(?<kind>fn|struct|enum|trait|type|const|static|mod|union)\s+(?<name>\w+)/d,
  ],
  java: [
    /^public\s+(?:(?:static|final|abstract|sealed|non-sealed|strictfp)\s+)*(?<kind>class|interface|enum|record|@interface)\s+(?<name>\w+)/d,
  ],
  kt: [
    /^(?:public\s+)?(?:(?:data|sealed|abstract|open|enum|inline|value|annotation|suspend|inner|operator|infix|tailrec|const|lateinit)\s+)*(?<kind>fun|class|interface|object|val|var|typealias)\s+(?:<[^>]*>\s*)?(?<name>[\w.]+)/d,
  ],
  swift: [
    /^(?:public|open)\s+(?:(?:final|static|class|mutating|indirect)\s+)*(?<kind>func|class|struct|enum|protocol|typealias|let|var|actor|extension)\s+(?<name>\w+)/d,
  ],
  rb: [/^\s{0,2}(?<kind>class|module|def)\s+(?<name>(?:self\.)?[\w:]+[?!=]?)/d],
  // C# types usually sit one level inside a namespace block.
  cs: [
    /^\s{0,4}public\s+(?:(?:static|sealed|abstract|partial|readonly|unsafe|ref)\s+)*(?<kind>class|interface|enum|struct|record)\s+(?<name>\w+)/d,
  ],
};

// Relative imports only. Package imports cannot be resolved without a build tool.
const IMPORTS: Record<string, readonly RegExp[]> = {
  js: [/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"](\.{1,2}\/[^'"\n]+)['"]/g],
  py: [/^\s*from\s+(\.+[\w.]*)\s+import\b/gm],
  rs: [/^\s*(?:pub\s+)?mod\s+(\w+)\s*;/gm],
  rb: [/\brequire_relative\s*\(?\s*['"]([^'"\n]+)['"]/g],
};
const importRules = (extension: string) =>
  RULES[extension] === js ? IMPORTS.js : (IMPORTS[extension] ?? []);

const extensionOf = (path: string) => {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1) : '';
};
const stemOf = (path: string) => {
  const extension = extensionOf(path);
  return extension ? path.slice(0, -extension.length - 1) : path;
};

function signature(lines: readonly string[], index: number, start: number) {
  let text = lines[index].slice(start);
  // Join continuation lines while a parameter list is open, so short signatures read whole.
  for (let next = index + 1; next < lines.length && next <= index + 4; next++) {
    const open = (text.match(/\(/g) ?? []).length - (text.match(/\)/g) ?? []).length;
    if (open <= 0 || text.length >= SIGNATURE_CHARS) break;
    text += ` ${lines[next].trim()}`;
  }
  return text
    .replace(/\s+/g, ' ')
    .replace(/\s*[{;:]?\s*$/, '')
    .slice(0, SIGNATURE_CHARS);
}

const sourceLines = (content: string) =>
  content ? content.replace(/\r?\n$/, '').split(/\r?\n/) : [];

type SourceSymbol = {
  name: string;
  signature: string;
  start: number;
  end: number;
  visible: boolean;
};

/** A span ends at the next top-level declaration or test, or at the end of the file. */
function declarations(path: string, lines: readonly string[]): SourceSymbol[] {
  const rules = RULES[extensionOf(path)];
  if (!rules) return [];
  const found: SourceSymbol[] = [];
  lines.forEach((line, index) => {
    for (const rule of rules) {
      const match = rule.exec(line);
      const name = match?.indices?.groups?.name;
      if (!match?.groups || !name) continue;
      const { kind, quote, name: label, exported } = match.groups;
      const heading = quote ? label.slice(0, SIGNATURE_CHARS) : signature(lines, index, name[0]);
      const previous = found.at(-1);
      if (previous) previous.end = index;
      found.push({
        name: label,
        signature: `${kind} ${heading}`,
        start: index + 1,
        end: lines.length,
        visible: rules !== js || exported === 'export',
      });
      return;
    }
  });
  for (const symbol of found)
    while (symbol.end > symbol.start && !lines[symbol.end - 1].trim()) symbol.end--;
  return found;
}

export function sourceSymbols(path: string, content: string): SourceSymbol[] {
  return declarations(path, sourceLines(content));
}

const symbolLine = ({ signature, start, end }: SourceSymbol) =>
  `  ${signature} (lines ${start}-${end})`;

function symbols(path: string, content: string) {
  const found = sourceSymbols(path, content).filter((symbol) => symbol.visible);
  const shown = found.slice(0, SYMBOLS_PER_FILE).map(symbolLine);
  if (found.length <= SYMBOLS_PER_FILE) return shown;
  return [...shown, `  ... ${found.length - SYMBOLS_PER_FILE} more symbols`];
}

const SCOPE_LEAD =
  'Files in the current slice copy [observation]. Read additional lines as needed.';

type FileScope = { path: string; bytes: number; text: string; outline: string };
export type LocalSliceScope = { files: FileScope[] };

const scopeBytes = (text: string) => Buffer.byteLength(text) + 2;
const scopeCharge = (text: string) => localSliceSourceBytes([{ bytes: scopeBytes(text) }]);

function sourceBlock(text: string) {
  const longest = (text.match(/`{3,}/g) ?? []).reduce(
    (length, run) => Math.max(length, run.length),
    2,
  );
  const fence = '`'.repeat(longest + 1);
  return `${fence}\n${text.endsWith('\n') ? text : `${text}\n`}${fence}`;
}

function scopeOptions(
  directory: string,
  path: string,
  names: ReadonlySet<string>,
  outlineRoom: number,
) {
  const file = scratchPath(directory, path);
  if (!lstatSync(file.full, { throwIfNoEntry: false }))
    return { outline: `${path} (new file)`, whole: null, spans: [] };
  let content: string;
  try {
    content = readScratchFile(directory, path, SOURCE_BYTES);
  } catch {
    return { outline: `${path} (read with tools)`, whole: null, spans: [] };
  }
  const lines = sourceLines(content);
  const symbols = declarations(path, lines);
  const named = symbols.filter(({ name }) => names.has(name));
  const other = symbols.filter(({ name }) => !names.has(name));
  let outline = `${path} (${lines.length} lines)`;
  for (const symbol of [...named, ...other].slice(0, SYMBOLS_PER_FILE)) {
    const next = `${outline}\n${symbolLine(symbol)}`;
    if (scopeCharge(next) > outlineRoom) break;
    outline = next;
  }
  return {
    outline,
    whole: content ? `${path} (whole file)\n${sourceBlock(content)}` : null,
    spans: named.map(
      ({ start, end }) =>
        `${path} lines ${start}-${end}\n${sourceBlock(lines.slice(start - 1, end).join('\n'))}`,
    ),
  };
}

/** Resolve Local evidence from this copy. Whole files, named spans and outlines share one budget. */
export function resolveLocalSliceScope(
  directory: string,
  slice: Pick<ChatPlanSlice, 'files' | 'brief'>,
  contextLength: number,
): LocalSliceScope | null {
  if (!Number.isFinite(contextLength) || contextLength <= 0) return null;
  const paths = [...new Set(slice.files)];
  if (!paths.length) return { files: [] };
  // Keep roughly half the prompt available for the brief, instructions and follow-up reads.
  const budget =
    Math.min(localSliceFileBytes(contextLength), 2 * localEvidenceBytes(contextLength)) -
    scopeCharge(SCOPE_LEAD);
  if (budget <= 0) return null;
  const names = new Set(slice.brief.match(/[\w$]+/g) ?? []);
  // Reserve a small outline for each file before spending the rest on source.
  const outlineRoom = Math.min(1200, Math.floor(budget / (6 * paths.length)));
  try {
    const options = paths.map((path) => scopeOptions(directory, path, names, outlineRoom));
    let remaining = budget - options.reduce((sum, { outline }) => sum + scopeCharge(outline), 0);
    if (remaining < 0) return null;
    const files = options.map(({ outline, whole, spans }, index) => {
      const initial = scopeCharge(outline);
      const room = initial + remaining;
      let source = '';
      if (whole && scopeCharge(whole) <= room) source = whole;
      else
        for (const span of spans) {
          const next = source ? `${source}\n\n${span}` : span;
          if (scopeCharge(next) <= room) source = next;
        }
      const text = source || outline;
      remaining -= scopeCharge(text) - initial;
      return { path: paths[index], bytes: scopeBytes(text), text, outline };
    });
    return { files };
  } catch {
    return null;
  }
}

/** Keep the outline available when the native tokenizer finds less room than the estimate. */
export function localSliceScopePrompt({ files }: LocalSliceScope) {
  return {
    text: [SCOPE_LEAD, ...files.map(({ text }) => text)].join('\n\n'),
    outline: [SCOPE_LEAD, ...files.map(({ outline }) => outline)].join('\n\n'),
  };
}

function resolveImport(importer: string, specifier: string, extension: string) {
  const directory = posix.dirname(importer);
  let target: string;
  if (extension === 'py') {
    const dots = /^\.+/.exec(specifier)?.[0].length ?? 0;
    const module = specifier.slice(dots).replaceAll('.', '/');
    if (!module) return null;
    target = posix.join(directory, '../'.repeat(dots - 1), module);
  } else target = posix.join(directory, specifier);
  target = posix.normalize(target);
  if (target === '..' || target.startsWith('../')) return null;
  // ESM sources import `./file.js` for `file.ts`; matching on the stem covers both.
  return stemOf(target);
}

/** Rank files by how many other files import them, then by path. Reads only small source files. */
export function outlineRepo(input: Pick<RepoMapInput, 'files' | 'read'>): RepoOutline {
  const byStem = new Map<string, string[]>();
  for (const { path } of input.files) {
    for (const stem of [stemOf(path), stemOf(path).replace(/\/(index|mod|__init__)$/, '')]) {
      const list = byStem.get(stem) ?? [];
      if (!list.includes(path)) list.push(path);
      byStem.set(stem, list);
    }
  }
  const importers = new Map<string, Set<string>>();
  const lines = new Map<string, string[]>();
  for (const file of input.files) {
    const extension = extensionOf(file.path);
    if (!RULES[extension] || file.bytes > SOURCE_BYTES) continue;
    let content: string;
    try {
      content = input.read(file.path);
    } catch {
      // An unreadable file still gets its path line.
      continue;
    }
    lines.set(file.path, symbols(file.path, content));
    for (const rule of importRules(extension)) {
      for (const match of content.matchAll(rule)) {
        const stem = resolveImport(file.path, match[1], extension);
        for (const target of (stem && byStem.get(stem)) || []) {
          if (target === file.path) continue;
          const set = importers.get(target) ?? new Set<string>();
          set.add(file.path);
          importers.set(target, set);
        }
      }
    }
  }
  const inbound = (path: string) => importers.get(path)?.size ?? 0;
  return [...input.files]
    .map((file) => file.path)
    .sort((a, b) => inbound(b) - inbound(a) || (a < b ? -1 : a > b ? 1 : 0))
    .map((path) => [path, ...(lines.get(path) ?? [])]);
}

/** Keep whole file blocks in rank order until the budget is spent, and say what was left out. */
export function cutRepoMap(base: string, outline: RepoOutline, budgetTokens: number): RepoMap {
  const note = (count: number) => `(${count} more files not shown. Use search to find them.)\n`;
  const reserve = estimateTokens(note(outline.length));
  let text = '';
  let shown = 0;
  for (const block of outline) {
    const next = `${text}${block.join('\n')}\n`;
    if (estimateTokens(next) + reserve > budgetTokens) continue;
    text = next;
    shown++;
  }
  const omitted = outline.length - shown;
  if (omitted) text += note(omitted);
  return { base, text, tokens: estimateTokens(text), shown, omitted };
}

export function buildRepoMap(input: RepoMapInput): RepoMap {
  return cutRepoMap(input.base, outlineRepo(input), input.budgetTokens);
}

const CacheSchema = z.object({
  version: z.literal(CACHE_VERSION),
  base: z.string(),
  outline: z.array(z.array(z.string()).min(1)),
});

/**
 * Build the map once per base commit. The ranked outline is cached as JSON under `directory`,
 * keyed by base, and cut to the caller's budget on every call, since models differ in context.
 * A missing or unreadable cache file only costs a rebuild.
 */
export function cachedRepoMap(directory: string, input: RepoMapInput): RepoMap {
  if (!/^[a-f0-9]{7,64}$/.test(input.base)) throw new Error('The base commit is not a hash.');
  const file = join(directory, `${input.base}.json`);
  let outline: RepoOutline | null = null;
  try {
    const cached = CacheSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    if (cached.base === input.base) outline = cached.outline;
  } catch {}
  if (!outline) {
    outline = outlineRepo(input);
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const temporary = `${file}.${process.pid}.tmp`;
      writeFileSync(
        temporary,
        JSON.stringify({ version: CACHE_VERSION, base: input.base, outline }),
        {
          mode: 0o600,
        },
      );
      moveOver(temporary, file);
    } catch {}
  }
  return cutRepoMap(input.base, outline, input.budgetTokens);
}
