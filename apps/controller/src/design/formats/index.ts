import {
  canonicalDesignSystem,
  type DesignFormat,
  type DesignSystem,
  DesignSystemSchema,
  flattenTokens,
  MAX_IMPORT_FILES,
  MAX_IMPORT_NOTES,
  type TokenSource,
} from '@crewkite/contracts';
import { writeAndroid } from './android.ts';
import { readCss, writeCss } from './css.ts';
import { readFigma, writeFigma } from './figma.ts';
import { type FormatFile, type FormatRead, FormatRefusal, type Note, oneLine } from './model.ts';
import { readSass, writeSass } from './sass.ts';
import { readShadcn, writeShadcn } from './shadcn.ts';
import { readStyleDictionary, writeStyleDictionary } from './style-dictionary.ts';
import { writeSwift } from './swift.ts';
import { readTailwind, writeTailwind } from './tailwind.ts';
import { readStudio, studioNeeds, writeStudio } from './tokens-studio.ts';
import { writeTypescript } from './typescript.ts';
import { readW3c, w3cNeeds, writeW3c } from './w3c.ts';

// The token formats a design system converts to and from. Each format is a pair of pure
// functions: a reader from files to a TokenSource with a note for every value it skipped or
// repaired, and a writer from a TokenSource to files. Every writer is deterministic, ends each
// file with a newline and writes a reference as a reference where its format has them. Nothing
// here touches the disk: the import reads the files and the export answers with text.

export type { FormatFile, FormatRead, Note } from './model.ts';

export type Format = {
  id: DesignFormat;
  label: string;
  read?: (files: readonly FormatFile[]) => FormatRead;
  /** Files the given ones name and the read needs, such as the token files of a resolver. */
  needs?: (files: readonly FormatFile[]) => string[];
  write: (source: TokenSource) => FormatFile[];
};

export const FORMATS: readonly Format[] = [
  {
    id: 'w3c-tokens',
    label: 'W3C design tokens',
    read: readW3c,
    needs: w3cNeeds,
    write: writeW3c,
  },
  {
    id: 'css-tokens',
    label: 'CSS variables',
    read: readCss,
    write: writeCss,
  },
  {
    id: 'tailwind-theme',
    label: 'Tailwind theme',
    read: readTailwind,
    write: writeTailwind,
  },
  {
    id: 'figma-variables',
    label: 'Figma variables',
    read: readFigma,
    write: writeFigma,
  },
  {
    id: 'tokens-studio',
    label: 'Tokens Studio',
    read: readStudio,
    needs: studioNeeds,
    write: writeStudio,
  },
  {
    id: 'style-dictionary',
    label: 'Style Dictionary',
    read: readStyleDictionary,
    write: writeStyleDictionary,
  },
  {
    id: 'shadcn-theme',
    label: 'shadcn/ui theme',
    read: readShadcn,
    write: writeShadcn,
  },
  {
    id: 'sass-variables',
    label: 'Sass variables',
    read: readSass,
    write: writeSass,
  },
  { id: 'typescript', label: 'TypeScript module', write: writeTypescript },
  { id: 'swift', label: 'Swift', write: writeSwift },
  {
    id: 'android',
    label: 'Android, Compose and XML',
    write: writeAndroid,
  },
];

export const formatOf = (id: DesignFormat) => FORMATS.find((format) => format.id === id) as Format;

/** The most bytes one import reads across its files. Each file is held to 1 MiB on its own. */
export const IMPORT_BYTES = 4 * 1024 * 1024;

/** The files read in a format, or the reason the format refuses them. */
export function readFormat(
  id: DesignFormat,
  files: readonly FormatFile[],
): FormatRead | { refused: string } {
  const format = formatOf(id);
  if (!format.read)
    return { refused: `${format.label} is written only. CrewKite does not read it.` };
  if (files.length === 0) return { refused: 'No file was given.' };
  if (files.length > MAX_IMPORT_FILES)
    return { refused: `An import reads at most ${MAX_IMPORT_FILES} files.` };
  const bytes = files.reduce((sum, file) => sum + Buffer.byteLength(file.text), 0);
  if (bytes > IMPORT_BYTES) return { refused: 'The files hold more than 4 MiB together.' };
  try {
    return format.read(files.map((file) => ({ ...file, text: file.text.replace(/^﻿/, '') })));
  } catch (failure) {
    if (failure instanceof FormatRefusal) return { refused: failure.message };
    // JSON.parse and the walks recurse, so input nested past the stack lands here.
    if (failure instanceof RangeError) return { refused: 'The file nests too deeply to read.' };
    throw failure;
  }
}

export function writeFormat(id: DesignFormat, source: TokenSource): FormatFile[] {
  return formatOf(id).write(source);
}

/** A draft from files in a token format, or why there is none. It saves nothing. */
export function importFormat(
  id: DesignFormat,
  files: readonly FormatFile[],
):
  | { system: DesignSystem; skipped: number; notes: Note[] }
  | { refused: 'design-file-invalid' | 'design-import-empty'; next: string } {
  const path = files[0]?.path ?? 'The import';
  const read = readFormat(id, files);
  // A reader of several files names the one it refuses. Any other refusal is about the first. A
  // refusal may quote the file, so it is cut to a sentence the answer can carry.
  if ('refused' in read)
    return {
      refused: 'design-file-invalid',
      next: oneLine(
        files.some((file) => read.refused.startsWith(file.path))
          ? read.refused
          : `${path}: ${read.refused}`,
        1000,
      ),
    };
  const notes = [...read.skipped, ...read.repaired]
    .slice(0, MAX_IMPORT_NOTES)
    .map((note) => ({ path: oneLine(note.path, 400), reason: oneLine(note.reason, 500) }));
  if (flattenTokens(read.source.tokens).length === 0)
    return {
      refused: 'design-import-empty',
      next: oneLine(
        `${path} holds no token CrewKite can keep.${notes[0] ? ` ${notes[0].path}: ${notes[0].reason}` : ''}`,
        1000,
      ),
    };
  const system = DesignSystemSchema.safeParse(
    canonicalDesignSystem({ ...read.source, components: [], rules: [] }),
  );
  if (!system.success)
    return {
      refused: 'design-file-invalid',
      next: oneLine(`${path} holds more than one design system can.`, 1000),
    };
  return { system: system.data, skipped: read.skipped.length, notes };
}
