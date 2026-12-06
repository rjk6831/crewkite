import { posix } from 'node:path';
import { ChatPlanSliceSchema } from '@crewkite/contracts';

type Draft = Record<string, unknown>;

const MAX_REPLY_BYTES = 65_000;
const MAX_PATH_CHOICES = 12;
const FINAL =
  /(?:^(?:<\|start\|>assistant)?|<\|end\|>\s*(?:<\|start\|>assistant)?)<\|channel\|>final(?:[ \t]+<\|constrain\|>[^<>]*)?<\|message\|>/;
const HEADING = /^(?:\*\*Plan\*\*|#{1,6}[ \t]+Plan)[ \t]*$/im;
const HEADED_DRAFT =
  /^(?:\*\*Plan\*\*|#{1,6}[ \t]+Plan)[ \t]*\r?\n[\s\S]*?(?:^\s*\{|^\s*```(?:json)?[ \t]*$)/im;
const CONSTRAINED_PLAN = /<\|channel\|>final[ \t]+<\|constrain\|>(?:Plan|json plan)<\|message\|>/i;
const PLAN_FENCE = /^[ \t]*```json[ \t]+plan[ \t]*$/im;
const TOOL_FRAME =
  /^(?:<\|start\|>assistant)?(?:<\|channel\|>(?:analysis|commentary))?\s*to=functions\./;

const record = (value: unknown): value is Draft =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** A raw analysis or tool frame carries no settled reply. */
function settledText(reply: string): string | null {
  const text = reply.trim();
  const final = FINAL.exec(text);
  if (final) return text.slice(final.index + final[0].length).replace(/<\|end\|>\s*$/, '');
  if (text.startsWith('<|') || TOOL_FRAME.test(text)) return null;
  return text;
}

export function localPlanMarked(reply: string): boolean {
  const text = settledText(reply);
  return (
    text !== null &&
    (HEADED_DRAFT.test(text) || PLAN_FENCE.test(text) || CONSTRAINED_PLAN.test(reply))
  );
}

/** Find a single plan object, keeping braces inside JSON strings out of the framing. */
export function readLocalPlan(reply: string): { draft: Draft; summary: string } | null {
  if (Buffer.byteLength(reply) > MAX_REPLY_BYTES || !reply.isWellFormed()) return null;
  const text = settledText(reply);
  if (
    !text ||
    (!localPlanMarked(reply) && !/^(?:\{|(?:```(?:json)?[ \t]*\r?\n\s*\{))/i.test(text.trimStart()))
  )
    return null;
  let found: { draft: Draft; summary: string } | null = null;
  let start = -1;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (start < 0) {
      if (char !== '{') continue;
      start = index;
      depth = 1;
      continue;
    }
    if (quoted) {
      if (char === '"' && !escaped) quoted = false;
      escaped = !escaped && char === '\\';
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) {
      try {
        const draft: unknown = JSON.parse(text.slice(start, index + 1));
        if (record(draft) && Array.isArray(draft.slices)) {
          if (found) return null;
          found = {
            draft,
            summary: text
              .slice(0, start)
              .replace(/[ \t]*```[^\n]*\s*$/, '')
              .replace(HEADING, '')
              .trim(),
          };
        }
      } catch {
        // A surrounding sentence can use braces too.
      }
      start = -1;
    }
  }
  return found;
}

type Intake = Readonly<{
  directory: string;
  paths: readonly string[];
  checks: readonly string[];
  symbols?: (path: string) => readonly string[];
}>;

export type LocalPathQuestion = Readonly<{
  slice: number;
  path: string;
  files: readonly string[];
  allowNew: boolean;
}>;

export type LocalPathChoice = Readonly<{ slice: number; path: string; chosen: string | null }>;

const validPath = ChatPlanSliceSchema.shape.files.element;
const under = (path: string, directory: string) => {
  const prefix = directory.endsWith('/') ? directory : `${directory}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
};

function namedSymbol(slice: Draft, files: readonly string[], symbols: Intake['symbols']) {
  if (!symbols) return undefined;
  const named = new Set(
    `${String(slice.title ?? '')} ${String(slice.brief ?? '')}`.match(/[A-Za-z_$][\w$]*/g),
  );
  const matches = files.filter((path) => symbols(path).some((name) => named.has(name)));
  return matches.length === 1 ? matches[0] : undefined;
}

/** Normalize controller-owned fields and name each path decision the draft still needs. */
export function normalizeLocalPlan(
  draft: Draft,
  { directory, paths, checks, symbols }: Intake,
  choices: readonly LocalPathChoice[] = [],
): { draft: Draft; questions: LocalPathQuestion[] } {
  const known = new Set(paths);
  const folders = Map.groupBy(known, (path) => posix.dirname(path));
  const basenames = Map.groupBy(known, (path) => posix.basename(path));
  const questions: LocalPathQuestion[] = [];
  const slices = Array.isArray(draft.slices)
    ? draft.slices.map((slice: unknown, index) => {
        if (!record(slice)) return slice;
        const { fileRanges: _ranges, ...normalized } = slice;
        if (slice.readOnly === true) normalized.doneWhen = [];
        if (
          slice.readOnly === false &&
          (!Array.isArray(slice.doneWhen) ||
            (checks.length > 0 && slice.doneWhen.length === 0) ||
            new Set(slice.doneWhen).size !== slice.doneWhen.length ||
            slice.doneWhen.some((id) => !checks.includes(id)))
        )
          normalized.doneWhen = [...checks];
        if (!Array.isArray(slice.files)) return normalized;
        const relative = slice.files.map((raw: unknown) =>
          typeof raw === 'string' ? under(raw, directory) : raw,
        );
        normalized.files = [
          ...new Set(
            relative.map((path: unknown) => {
              if (typeof path !== 'string' || known.has(path) || !validPath.safeParse(path).success)
                return path;
              const folder = posix.dirname(path);
              const siblings = folders.get(folder) ?? [];
              const stem = posix.basename(path, posix.extname(path));
              const near = siblings.filter(
                (candidate) =>
                  posix.extname(candidate) === posix.extname(path) &&
                  posix.basename(candidate).startsWith(stem),
              );
              const exact = namedSymbol(slice, near, symbols);
              if (exact) return exact;
              // An invented directory can still have a real basename elsewhere in the copy.
              const sameName = basenames.get(posix.basename(path)) ?? [];
              const grounded = near.length
                ? near
                : [
                    ...sameName.filter((candidate) => candidate.startsWith(`${folder}/`)),
                    ...sameName,
                  ];
              const candidates = [...new Set([...grounded, ...siblings])]
                .filter((candidate) => validPath.safeParse(candidate).success)
                .slice(0, MAX_PATH_CHOICES);
              const allowNew = slice.readOnly === false;
              const chosen = choices.find(
                (choice) => choice.slice === index && choice.path === path,
              );
              if (chosen && chosen.chosen === null && allowNew) return path;
              if (chosen?.chosen && candidates.includes(chosen.chosen)) return chosen.chosen;
              if (!questions.some((question) => question.slice === index && question.path === path))
                questions.push({ slice: index, path, files: candidates, allowNew });
              return path;
            }),
          ),
        ];
        return normalized;
      })
    : draft.slices;
  return { draft: { ...draft, slices }, questions };
}
