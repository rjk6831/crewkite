import {
  type DesignToken,
  type FlatToken,
  flattenTokens,
  isReference,
  ModifierNameSchema,
  referencePath,
  type Token,
  type TokenGroup,
  TokenGroupSchema,
  type TokenSource,
} from '@crewkite/contracts';
import { split } from '../import.ts';
import { cssRefused, leftOut, readHinted, weightNote } from './css.ts';
import {
  defaultFirst,
  descriptionOf,
  type FormatFile,
  type FormatRead,
  FormatRefusal,
  type Found,
  type Layer,
  leftOutOf,
  Reading,
  uniqueNames,
} from './model.ts';
import { COMPUTED, dashed, MAX_VALUE_LENGTH, sassText, TOO_LONG, writableCss } from './values.ts';

// Sass variables: `$<group>-<path>: value;` with a reference written as the variable it names,
// and one map per mode context, `$mode-<modifier>-<context>`, keyed by the variable each value
// replaces. The maps need no @use: a project reads them with map.get or a loop of its own. Every
// context gets a map, the default first, so the reader knows each modifier's default. As in CSS,
// nested groups come back as one dashed name. A value that does math or calls a function is
// refused, since the contract keeps plain values and references.

const PREFIX = new RegExp(`^(${TokenGroupSchema.options.join('|')})-(.+)$`);
const MODE = new RegExp(`^mode-(${ModifierNameSchema.options.join('|')})-(.+)$`);

/** A declaration or a map entry. `hint` is a comment after it on the same line, as in CSS. */
type Statement = { name: string; value: string; description?: string; hint?: string };

/**
 * Top-level variable declarations in order. Comments on the lines just before one are its
 * description, and a blank line between ends that. A comment after one on the same line is its
 * hint. Rules, mixins and at-rules are passed by, and nothing inside them is read.
 */
function statements(text: string): Statement[] {
  const out: Statement[] = [];
  let buffer = '';
  // Whether the buffer holds only whitespace, kept as it grows so no comment rescans it.
  let blank = true;
  let comment: string | undefined;
  let newlines = 0;
  let last: Statement | undefined;
  let depth = 0;
  let braces = 0;
  let line = 1;
  let opened = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index] as string;
    const next = text[index + 1];
    if (char === '/' && (next === '/' || next === '*')) {
      const end =
        next === '/'
          ? (text.indexOf('\n', index) + 1 || text.length + 1) - 1
          : text.indexOf('*/', index + 2);
      if (end < 0) throw new FormatRefusal(`The comment on line ${line} never closes.`);
      const body = text.slice(index + 2, end);
      if (depth > 0) {
        buffer += text.slice(index, next === '/' ? end : end + 2);
        blank = false;
      } else if (braces === 0 && blank) {
        if (last) last.hint = body.trim();
        else {
          comment = comment && next === '/' ? `${comment} ${body}` : body;
          newlines = 0;
        }
      }
      line += body.split('\n').length - 1;
      index = next === '/' ? end - 1 : end + 1;
      continue;
    }
    if (char === '"' || char === "'") {
      let end = index + 1;
      while (end < text.length && text[end] !== char && text[end] !== '\n')
        end += text[end] === '\\' ? 2 : 1;
      buffer += text.slice(index, end + 1);
      blank = false;
      index = end;
      continue;
    }
    if (char === '\n') {
      line++;
      last = undefined;
      if (blank && comment !== undefined && ++newlines > 1) comment = undefined;
    }
    if (char === '(' && depth++ === 0) opened = line;
    else if (char === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0 && char === '{') braces++;
    else if (depth === 0 && char === '}') {
      if (--braces < 0) throw new FormatRefusal(`Line ${line} closes a block that never opened.`);
      buffer = '';
      blank = true;
      comment = undefined;
      last = undefined;
      continue;
    } else if (depth === 0 && braces === 0 && char === ';') {
      const match = /^\$([A-Za-z0-9_-]+)\s*:\s*([\s\S]*)$/.exec(buffer.trim());
      last = undefined;
      if (match) {
        const description = descriptionOf(comment);
        last = {
          name: match[1] as string,
          value: (match[2] as string)
            .trim()
            .replace(/!(?:default|global)$/, '')
            .trim(),
          ...(description ? { description } : {}),
        };
        out.push(last);
      }
      buffer = '';
      blank = true;
      comment = undefined;
      continue;
    }
    if (braces === 0) {
      buffer += char;
      if (blank && !/\s/.test(char)) blank = false;
    }
  }
  if (depth > 0) throw new FormatRefusal(`The parenthesis opened on line ${opened} never closes.`);
  if (braces > 0) throw new FormatRefusal('A block never closes.');
  return out;
}

/** A Sass value without the parentheses a list or map wraps it in. */
const unwrap = (value: string) => {
  const trimmed = value.trim();
  return trimmed.startsWith('(') && trimmed.endsWith(')') ? trimmed.slice(1, -1).trim() : trimmed;
};

/** A map's body split at its top-level commas. Comments and strings may hold commas of their own. */
function entriesOf(body: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < body.length; index++) {
    const char = body[index] as string;
    if (char === '/' && (body[index + 1] === '/' || body[index + 1] === '*')) {
      const end = body.indexOf(body[index + 1] === '/' ? '\n' : '*/', index + 2);
      index = end < 0 ? body.length : end + (body[index + 1] === '/' ? 0 : 1);
    } else if (char === '"' || char === "'") {
      const end = body.indexOf(char, index + 1);
      index = end < 0 ? body.length : end;
    } else if (char === '(') depth++;
    else if (char === ')') depth--;
    else if (char === ',' && depth === 0) {
      out.push(body.slice(start, index));
      start = index + 1;
    }
  }
  out.push(body.slice(start));
  return out.filter((entry) => entry.trim());
}

/**
 * The entries of a map, each with the comments just before it as its description. A comment on
 * the line an entry ends on is that entry's hint.
 */
function mapEntries(value: string): Statement[] | undefined {
  if (!value.trim().startsWith('(')) return undefined;
  const out: Statement[] = [];
  for (const entry of entriesOf(unwrap(value))) {
    const notes: string[] = [];
    let at = 0;
    let sameLine = true;
    for (;;) {
      while (at < entry.length && /\s/.test(entry[at] as string)) {
        if (entry[at] === '\n') sameLine = false;
        at++;
      }
      const line = entry.startsWith('//', at);
      if (!line && !entry.startsWith('/*', at)) break;
      const end = entry.indexOf(line ? '\n' : '*/', at + 2);
      const stop = end < 0 ? entry.length : end;
      const body = entry.slice(at + 2, stop);
      const previous = out.at(-1);
      if (sameLine && previous) previous.hint = body.trim();
      else notes.push(body);
      sameLine = false;
      at = line || end < 0 ? stop : stop + 2;
    }
    const match = /^(['"]?)([A-Za-z0-9_-]+)\1\s*:\s*([\s\S]+)$/.exec(entry.slice(at));
    if (!match) continue;
    const description = descriptionOf(notes.join(' '));
    out.push({
      name: match[2] as string,
      value: match[3] as string,
      ...(description ? { description } : {}),
    });
  }
  return out;
}

function found(statement: Statement, reading: Reading, at: string): Found {
  const key = statement.name;
  const where = at ? `${at}: ${key}` : `$${key}`;
  const match = PREFIX.exec(key);
  if (!match)
    return {
      key,
      at: where,
      names: [],
      value: {
        reason:
          'names no group. Start it with color-, type-, spacing-, radius-, shadow- or motion-.',
      },
    };
  const group = match[1] as TokenGroup;
  const name = match[2] as string;
  const description = statement.description ? { $description: statement.description } : {};
  const base = { key, at: where, group, names: [name] };
  if (statement.value.length > MAX_VALUE_LENGTH) return { ...base, value: { reason: TOO_LONG } };
  const value = unwrap(statement.value);
  const alias = /^\$([A-Za-z0-9_-]+)$/.exec(value)?.[1];
  if (alias) return { ...base, value: { ref: alias, ...description } };
  if (/\$|#\{/.test(value)) return { ...base, value: { reason: COMPUTED } };
  const parsed = readHinted(group, name, value, statement.hint);
  if ('token' in parsed && parsed.repaired) reading.repair(where, parsed.repaired);
  return { ...base, value: 'token' in parsed ? { token: parsed.token, ...description } : parsed };
}

export function readSass(files: readonly FormatFile[]): FormatRead {
  const reading = new Reading();
  const base: Found[] = [];
  const layers: Layer[] = [];
  const defaults: Record<string, string> = {};
  for (const file of files)
    for (const statement of statements(file.text)) {
      const mode = MODE.exec(statement.name);
      if (!mode) {
        base.push(found(statement, reading, ''));
        continue;
      }
      const [, modifier = '', context = ''] = mode;
      const entries = mapEntries(statement.value);
      if (!entries) {
        reading.skip(`$${statement.name}`, 'is not a map of the values one mode sets.');
        continue;
      }
      defaults[modifier] ??= context;
      layers.push({
        modifier,
        context,
        at: `$${statement.name}`,
        found: entries.map((entry) => found(entry, reading, `$${statement.name}`)),
      });
    }
  return reading.build(base, layers, defaults);
}

const variable = (path: string) => `$${dashed(path)}`;

/** A token's value as Sass: the variable a reference names, else its CSS text. */
function sassValue(token: DesignToken, inMap: boolean): string | undefined {
  if (isReference(token.$value)) return variable(referencePath(token.$value as string));
  const text = writableCss(token as Token);
  if (text === undefined) return undefined;
  return sassText(inMap && split(text, ',').length > 1 ? `(${text})` : text);
}

const comment = (description: string | undefined, indent: string) =>
  description ? [`${indent}// ${description}`] : [];
const hint = (path: string, token: DesignToken) => {
  const note = weightNote(path, token);
  return note ? ` // ${note}` : '';
};

export function writeSass(source: TokenSource): FormatFile[] {
  // Sass reads - and _ in a name as the same character, so $color-a-b and $color-a_b are one.
  const { kept, clashes } = uniqueNames(flattenTokens(source.tokens), variable, (name) =>
    name.toLowerCase().replaceAll('_', '-'),
  );
  const { held, noteOf } = leftOutOf(kept, cssRefused);
  const names = new Map(held.map((flat) => [flat.path, flat.name]));
  const left: string[] = [];
  // The value as a map entry or a variable writes it, or undefined with its note in `left`.
  const written = (item: FlatToken, mode?: string) => {
    const inMap = mode !== undefined;
    const note = noteOf(item, mode);
    const value = note ? undefined : sassValue(item.token, inMap);
    if (value === undefined) left.push(note ?? leftOut(item.path, item.token));
    return value;
  };
  const lines = kept.flatMap((item) => {
    const value = written(item);
    if (value === undefined) return [];
    const { name, path, token } = item;
    return [...comment(token.$description, ''), `${name}: ${value};${hint(path, token)}`];
  });
  const maps = defaultFirst(source).map(({ name, context, overrides }) => {
    const entries = overrides.flatMap((item) => {
      const key = names.get(item.path);
      const value = key && written(item, `${name} ${context}`);
      if (!key || value === undefined) return [];
      const { path, token } = item;
      return [
        ...comment(token.$description, '  '),
        `  '${key.slice(1)}': ${value},${hint(path, token)}`,
      ];
    });
    return entries.length === 0
      ? `$mode-${name}-${context}: ();`
      : [`$mode-${name}-${context}: (`, ...entries, ');'].join('\n');
  });
  // A blank line ends a description, so the notes at the top describe no variable.
  const notes = [...clashes, ...new Set(left)].map((note) => `// ${note}`).join('\n');
  const text = [notes, lines.join('\n'), ...maps].filter(Boolean).join('\n\n');
  return [{ path: '_tokens.scss', text: `${text}\n` }];
}
