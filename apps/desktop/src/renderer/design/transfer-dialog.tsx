import type { DesktopSource } from '@crewkite/client';
import {
  DESIGN_READ_FORMATS,
  type DesignFormat,
  type DesignSystem,
  type DesignSystemDraft,
  type DesignSystemExport,
  DesignSystemRecordSchema,
  flattenTokens,
  MAX_IMPORT_FILES,
} from '@crewkite/contracts';
import { Copy, Download, FileInput, Upload } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { Dialog } from '../components.tsx';
import { Select } from '../select.tsx';
import { exportDesignSystem, importDesignSystem, type ThreadSource } from '../thread/commands.ts';
import { modeRows } from './sheet.ts';
import { IMPORT_SOURCES, type ImportSource, plainProblem } from './start.ts';
import { Radios } from './tokens-sheet.tsx';

type Side = 'import' | 'export';
/** The formats an export writes, the eight that read back first, with the file each one makes. */
const EXPORT_FORMATS: readonly { id: DesignFormat; label: string; hint: string }[] = [
  { id: 'w3c-tokens', label: 'W3C tokens', hint: '.json + resolver' },
  { id: 'css-tokens', label: 'CSS tokens', hint: '.css' },
  { id: 'tailwind-theme', label: 'Tailwind theme', hint: '@theme' },
  { id: 'figma-variables', label: 'Figma variables', hint: '.tokens.json' },
  { id: 'tokens-studio', label: 'Tokens Studio', hint: '.json' },
  { id: 'style-dictionary', label: 'Style Dictionary', hint: '.json' },
  { id: 'shadcn-theme', label: 'shadcn theme', hint: 'globals.css' },
  { id: 'sass-variables', label: 'Sass variables', hint: '.scss' },
  { id: 'typescript', label: 'TypeScript module', hint: '.ts' },
  { id: 'swift', label: 'Swift', hint: '.swift' },
  { id: 'android', label: 'Android', hint: 'Compose, XML' },
];
const READS = new Set<string>(DESIGN_READ_FORMATS);
/** Lines the preview draws. Copy and Save always take the whole file. */
const PREVIEW_LINES = 400;
const plural = (count: number, one: string, many = `${one}s`) =>
  `${count.toLocaleString()} ${count === 1 ? one : many}`;
const lineCount = (text: string) => text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
const kilobytes = (text: string) =>
  `${Math.max(1, Math.ceil(new TextEncoder().encode(text).byteLength / 1024)).toLocaleString()} KB`;

/**
 * One dialog for every token format. Import reads project files into a draft the page opens, and
 * saves nothing. Export writes the saved version: the page shows the files the controller wrote,
 * Copy takes one of them, and Save asks main for the export again and writes it where the person
 * picks, so the page never hands main a byte or a path.
 */
export function TransferDialog({
  source,
  projectId,
  saved,
  version,
  unsaved,
  onImported,
  onClose,
}: {
  source: ThreadSource & Pick<DesktopSource, 'saveDesignExport'>;
  projectId: string;
  /** The saved version, or null before version 1. */
  saved: DesignSystem | null;
  version: number;
  unsaved: boolean;
  onImported: (draft: DesignSystemDraft) => void;
  onClose: () => void;
}) {
  const ids = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const [side, setSide] = useState<Side>(saved ? 'export' : 'import');
  // The version an export answered with. When a newer one was saved elsewhere, the head names
  // that version alone, since the counts on this page are from the older one.
  const [exported, setExported] = useState<number | null>(null);
  const summary = !saved
    ? 'No version is saved yet.'
    : exported === null || exported === version
      ? systemLine(saved, version)
      : `Version ${exported}`;
  return (
    <Dialog title="Import and export" onClose={onClose} wide>
      <div className="tx-body">
        <div className="tx-top">
          <p className="ds-hint">{summary}</p>
          <fieldset className="dp-radio-set">
            <legend className="ds-sr">Direction</legend>
            <Radios
              name={`${ids}-side`}
              value={side}
              onPick={setSide}
              options={[
                {
                  id: 'import',
                  label: (
                    <>
                      <Upload size={13} aria-hidden="true" /> Import
                    </>
                  ),
                },
                {
                  id: 'export',
                  label: (
                    <>
                      <Download size={13} aria-hidden="true" /> Export
                    </>
                  ),
                },
              ]}
            />
          </fieldset>
          <p className="ds-hint">
            Import reads files into a draft. Export writes the saved version.
          </p>
        </div>
        {side === 'export' ? (
          <ExportSide
            source={source}
            projectId={projectId}
            saved={saved}
            version={version}
            unsaved={unsaved}
            onVersion={setExported}
          />
        ) : (
          <ImportSide
            source={source}
            projectId={projectId}
            unsaved={unsaved}
            onImported={onImported}
          />
        )}
      </div>
    </Dialog>
  );
}

function systemLine(system: DesignSystem, version: number) {
  const rows = modeRows(system);
  const brand = rows.find((row) => row.name === 'brand');
  const modifiers = rows.filter((row) => row.name !== 'brand').length;
  return [
    `Version ${version}`,
    plural(flattenTokens(system.tokens).length, 'token'),
    ...(modifiers ? [plural(modifiers, 'modifier')] : []),
    ...(brand ? [plural(brand.contexts.length, 'brand')] : []),
  ].join(', ');
}

function FormatList<T extends string>({
  name,
  groups,
  value,
  onPick,
}: {
  name: string;
  groups: readonly { title: string; items: readonly { id: T; label: string; hint: string }[] }[];
  value: T;
  onPick: (id: T) => void;
}) {
  return (
    <div className="tx-formats">
      {groups.map((group) => (
        <fieldset key={group.title} className="tx-format-group">
          <legend>{group.title}</legend>
          {group.items.map((item) => (
            <label key={item.id} className="tx-format">
              <input
                type="radio"
                name={name}
                value={item.id}
                checked={value === item.id}
                onChange={() => onPick(item.id)}
              />
              <span className="tx-format-name">{item.label}</span>
              <code className="tx-format-hint">{item.hint}</code>
            </label>
          ))}
        </fieldset>
      ))}
    </div>
  );
}

function ExportSide({
  source,
  projectId,
  saved,
  version,
  unsaved,
  onVersion,
}: {
  source: ThreadSource & Pick<DesktopSource, 'saveDesignExport'>;
  projectId: string;
  saved: DesignSystem | null;
  version: number;
  unsaved: boolean;
  onVersion: (version: number) => void;
}) {
  const ids = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const [format, setFormat] = useState<DesignFormat>('css-tokens');
  const [answer, setAnswer] = useState<DesignSystemExport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [file, setFile] = useState(0);
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  // Exports already written for this version, so moving back to a format reads nothing again.
  const written = useRef(new Map<string, DesignSystemExport>());

  useEffect(() => {
    if (!saved) return;
    let live = true;
    const key = `${version}:${format}`;
    const known = written.current.get(key);
    setFile(0);
    setNote(null);
    setError(null);
    setAnswer(known ?? null);
    if (known) {
      onVersion(known.version);
      return;
    }
    exportDesignSystem(source, projectId, format).then(
      (next) => {
        written.current.set(key, next);
        if (!live) return;
        setAnswer(next);
        onVersion(next.version);
      },
      (failure) => {
        if (live)
          setError(failure instanceof Error ? failure.message : 'The export could not be written.');
      },
    );
    return () => {
      live = false;
    };
  }, [source, projectId, format, version, saved, onVersion]);

  const label = EXPORT_FORMATS.find((item) => item.id === format)?.label ?? format;
  const shown = answer?.files[file] ?? answer?.files[0] ?? null;
  const lines = shown ? shown.text.split('\n') : [];
  const total = shown ? lineCount(shown.text) : 0;

  async function copy() {
    if (!shown) return;
    try {
      await navigator.clipboard.writeText(shown.text);
      setNote({ text: `Copied ${shown.path}.`, error: false });
    } catch {
      setNote({ text: 'The clipboard is blocked. Save the file instead.', error: true });
    }
  }
  async function save() {
    if (!source.saveDesignExport) return;
    setSaving(true);
    setNote(null);
    try {
      const done = await source.saveDesignExport({ projectId, format });
      if (done !== 'cancelled')
        setNote({
          text:
            done.files === 1
              ? `Saved version ${done.version} as ${done.place}.`
              : `Saved version ${done.version} as ${plural(done.files, 'file')} in ${done.place}.`,
          error: false,
        });
    } catch (failure) {
      setNote({
        text: failure instanceof Error ? failure.message : 'The export could not be saved.',
        error: true,
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="tx-columns">
      <FormatList
        name={`${ids}-format`}
        value={format}
        onPick={setFormat}
        groups={[
          { title: 'Read and write', items: EXPORT_FORMATS.filter((item) => READS.has(item.id)) },
          { title: 'Write only', items: EXPORT_FORMATS.filter((item) => !READS.has(item.id)) },
        ]}
      />
      <div className="tx-pane">
        {!saved ? (
          <p className="ds-hint">Save version 1, then export writes it in any of these formats.</p>
        ) : (
          <>
            <div className="tx-pane-head">
              <h3>{label}</h3>
              {answer && (
                <span className="ds-hint">
                  Version {answer.version},{' '}
                  {answer.files.length === 1
                    ? (answer.files[0]?.path ?? '')
                    : `${plural(answer.files.length, 'file')}`}
                </span>
              )}
            </div>
            {unsaved && (
              <p className="ds-note">
                Export writes version {answer?.version ?? version}. Your unsaved changes are not in
                it.
              </p>
            )}
            <p className="ds-hint dp-scan-state" role="status">
              {!answer && !error ? `Writing the ${label} export.` : ''}
            </p>
            {answer && answer.files.length > 1 && (
              <div className="ds-field">
                <span className="ds-label" id={`${ids}-file`}>
                  File
                </span>
                <Select
                  aria-labelledby={`${ids}-file`}
                  value={String(file)}
                  onChange={(event) => setFile(Number(event.target.value))}
                >
                  {answer.files.map((item, index) => (
                    <option key={item.path} value={String(index)}>
                      {item.path}
                    </option>
                  ))}
                </Select>
              </div>
            )}
            {error ? (
              <p className="ds-field-error" role="alert">
                {error}
              </p>
            ) : (
              shown && (
                // Chromium gives a scrolling box a tab stop of its own, so the keys scroll the file.
                <section className="tx-code" aria-label={`${shown.path}, ${plural(total, 'line')}`}>
                  <pre>{lines.slice(0, PREVIEW_LINES).join('\n')}</pre>
                </section>
              )
            )}
          </>
        )}
      </div>
      <div className="tx-foot">
        <p className="ds-hint">
          {shown &&
            `${plural(total, 'line')}, ${kilobytes(shown.text)}.${total > PREVIEW_LINES ? ` The preview shows the first ${PREVIEW_LINES}. Copy and Save take the whole file.` : ''}`}
          {!source.saveDesignExport && ' Saving files needs the desktop app.'}
        </p>
        <p className={note?.error ? 'ds-field-error' : 'ds-hint'} role="status">
          {note?.text}
        </p>
        <button
          type="button"
          className="button secondary"
          disabled={!shown}
          onClick={() => void copy()}
        >
          <Copy size={13} aria-hidden="true" />
          Copy
        </button>
        <button
          type="button"
          className="button primary"
          disabled={!answer || saving || !source.saveDesignExport}
          onClick={() => void save()}
        >
          <Download size={13} aria-hidden="true" />
          {saving ? 'Saving' : answer && answer.files.length > 1 ? 'Save files' : 'Save file'}
        </button>
      </div>
    </div>
  );
}

function ImportSide({
  source,
  projectId,
  unsaved,
  onImported,
}: {
  source: ThreadSource;
  projectId: string;
  unsaved: boolean;
  onImported: (draft: DesignSystemDraft) => void;
}) {
  const ids = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const [kind, setKind] = useState<ImportSource>('w3c-tokens');
  const [path, setPath] = useState('');
  const [more, setMore] = useState('');
  const [reading, setReading] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [draft, setDraft] = useState<DesignSystemDraft | null>(null);
  const isFormat = READS.has(kind);
  const picked = IMPORT_SOURCES.find((item) => item.id === kind);
  const also = more
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  function pick(next: ImportSource) {
    setKind(next);
    setDraft(null);
    setProblem(null);
  }
  async function read() {
    const first = path.trim();
    const paths = isFormat ? [first, ...also] : [first];
    const bad = paths.find((item) => !DesignSystemRecordSchema.shape.path.safeParse(item).success);
    if (bad !== undefined) {
      setProblem(
        bad
          ? `${bad} is not a path inside the project.`
          : `Name a file inside the project, such as ${picked?.example}.`,
      );
      return;
    }
    if (paths.length > MAX_IMPORT_FILES) {
      setProblem(`One import reads at most ${MAX_IMPORT_FILES} files.`);
      return;
    }
    setReading(true);
    setProblem(null);
    setDraft(null);
    try {
      const answer = await importDesignSystem(source, {
        projectId,
        source: kind,
        path: first,
        ...(isFormat && also.length > 0 ? { also } : {}),
      });
      if ('draft' in answer) setDraft(answer.draft);
      else setProblem(plainProblem(answer.next, first));
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : 'The files could not be read.');
    } finally {
      setReading(false);
    }
  }

  const count = draft ? flattenTokens(draft.system.tokens).length : 0;
  return (
    <div className="tx-columns">
      <FormatList
        name={`${ids}-kind`}
        value={kind}
        onPick={pick}
        groups={[
          {
            title: 'Token formats',
            items: IMPORT_SOURCES.filter((item) => READS.has(item.id)).map((item) => ({
              ...item,
              hint: item.example,
            })),
          },
          {
            title: 'Other files, read by guessing',
            items: IMPORT_SOURCES.filter((item) => !READS.has(item.id)).map((item) => ({
              ...item,
              hint: item.example,
            })),
          },
        ]}
      />
      <div className="tx-pane">
        <div className="tx-pane-head">
          <h3>{picked?.label}</h3>
        </div>
        <label className="ds-field">
          <span className="ds-label">File</span>
          <input
            className="ds-code-field"
            value={path}
            placeholder={picked?.example}
            spellCheck={false}
            onChange={(event) => setPath(event.target.value)}
          />
        </label>
        {isFormat && (
          <label className="ds-field">
            <span className="ds-label">More files, one path a line</span>
            <textarea
              className="ds-code-field"
              rows={3}
              value={more}
              spellCheck={false}
              onChange={(event) => setMore(event.target.value)}
            />
          </label>
        )}
        <p className="ds-hint">
          {isFormat
            ? `A resolver or a Tokens Studio metadata file brings the files it names. One import reads up to ${MAX_IMPORT_FILES} files and 4 MiB in all.`
            : 'The file is read once. A value it cannot map is counted as skipped.'}
        </p>
        {problem && (
          <p className="ds-field-error" role="alert">
            {problem}
          </p>
        )}
        <div className="tx-result">
          <p className="dp-scan-state" role="status">
            {reading ? 'Reading the files.' : ''}
            {draft && (
              <>
                <FileInput size={13} aria-hidden="true" /> Read {plural(count, 'token')}.{' '}
                {draft.skipped > 0
                  ? `${plural(draft.skipped, 'value')} skipped.`
                  : 'Every value mapped.'}
              </>
            )}
          </p>
          {draft?.notes && draft.notes.length > 0 && (
            <ul className="tx-notes" aria-label="Import notes">
              {draft.notes.map((item, index) => (
                // Two notes can share a path and a reason, so the index keeps keys apart.
                // biome-ignore lint/suspicious/noArrayIndexKey: notes never reorder
                <li key={index}>
                  <code>{item.path}</code> {item.reason}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      <div className="tx-foot">
        <p className="ds-hint">
          {draft && unsaved
            ? 'Opening it asks before it replaces your unsaved changes.'
            : 'Nothing is saved until you review and save.'}
        </p>
        <span />
        <button
          type="button"
          className="button secondary"
          disabled={reading}
          onClick={() => void read()}
        >
          {reading ? 'Reading' : 'Read files'}
        </button>
        <button
          type="button"
          className="button primary"
          disabled={!draft}
          onClick={() => draft && onImported(draft)}
        >
          Open as draft
        </button>
      </div>
    </div>
  );
}
