import {
  type DesignSystem,
  DesignSystemRecordSchema,
  flattenTokens,
  tokenTiers,
} from '@crewkite/contracts';
import { FileText, Info, PenLine } from 'lucide-react';
import { type CSSProperties, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Select } from '../select.tsx';
import { draftDesignSystem, importDesignSystem, type ThreadSource } from '../thread/commands.ts';
import tokensCss from '../tokens.css?raw';
import { type ColorCheck, cssValue, valueText } from './model.ts';
import {
  crewkiteTemplate,
  IMPORT_SOURCES,
  type ImportSource,
  NEUTRAL_TEMPLATE,
  type Probe,
  plainProblem,
  probeImports,
  sourceLabel,
} from './start.ts';

/** The three ways to start, each in one sentence, for a project with no system. */
export const START_WAYS: readonly {
  id: 'import' | 'template' | 'describe';
  label: string;
  text: string;
}[] = [
  {
    id: 'import',
    label: 'Import from a file',
    text: 'Read a stylesheet, a Tailwind config, a tokens file or DESIGN.md from this project into a draft.',
  },
  {
    id: 'template',
    label: 'Start from a template',
    text: 'A small system to edit: neutral greys with one accent, or the tokens CrewKite uses.',
  },
  {
    id: 'describe',
    label: 'Describe it',
    text: 'Write the look in your own words. A draft comes back for you to review value by value.',
  },
];

export type Started = {
  system: DesignSystem;
  banner: string;
  skipped: number;
  /** A design system file is adopted where it stands, so it saves back to its own path. */
  path?: string;
};

export const notMapped = (count: number) =>
  count === 0
    ? 'Every value mapped.'
    : `${count} ${count === 1 ? 'value was' : 'values were'} not mapped.`;

/**
 * The empty editor. Every way in ends in a draft the person reviews; nothing here writes a file.
 * The import list comes from asking for the paths projects usually use, since no command lists a
 * project's files.
 */
export function StartPanel({
  source,
  projectId,
  projectName,
  isColor,
  onStart,
}: {
  source: ThreadSource;
  projectId: string;
  projectName: string;
  isColor: ColorCheck;
  onStart: (started: Started) => void;
}) {
  const ids = useId();
  const [probes, setProbes] = useState<Probe[] | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [sourceId, setSourceId] = useState<ImportSource>('css-variables');
  const [path, setPath] = useState('');
  const [importing, setImporting] = useState(false);
  const [importNote, setImportNote] = useState<string | null>(null);
  const [description, setDescription] = useState('');
  const [describing, setDescribing] = useState(false);
  const [describeNote, setDescribeNote] = useState<string | null>(null);
  // An import or a draft can answer after the sheet closed, and then starts nothing.
  const live = useRef(true);
  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );
  useEffect(() => {
    let live = true;
    probeImports((probe) => importDesignSystem(source, { projectId, ...probe })).then(
      (found) => {
        if (!live) return;
        setProbes(found);
        // The first file that reads fills the form, so Import is one press away.
        const pick = found.find((probe) => 'draft' in probe) ?? found[0];
        if (pick) {
          setSourceId(pick.source);
          setPath(pick.path);
        }
      },
      (failure: unknown) =>
        live &&
        setProbeError(
          failure instanceof Error ? failure.message : 'The project files could not be read.',
        ),
    );
    return () => {
      live = false;
    };
  }, [source, projectId]);

  // Each template with what its card shows: its size, its first colors and the tiers it holds.
  const templates = useMemo(
    () =>
      [
        {
          name: 'Neutral',
          from: 'the Neutral template',
          text: 'A grey scale, one accent, a 4 px spacing scale and two shadows.',
          system: NEUTRAL_TEMPLATE,
        },
        {
          name: 'CrewKite tokens',
          from: 'the CrewKite tokens',
          text: 'The dark theme colors, 2 px spacing and radius steps, and both font stacks.',
          system: crewkiteTemplate(tokensCss, isColor),
        },
      ].map((template) => {
        const flat = flattenTokens(template.system.tokens);
        const tiers = new Set(tokenTiers(template.system).map(({ tier }) => tier));
        return {
          ...template,
          count: flat.length,
          colors: flat
            .filter(({ group }) => group === 'color')
            .flatMap(({ token }) => cssValue('color', valueText(token), isColor) ?? [])
            .filter((css, index, all) => all.indexOf(css) === index)
            .slice(0, 6),
          tiers: ['primitive', 'semantic', 'component']
            .filter((tier) => tiers.has(tier as 'primitive'))
            .map((tier) => `${tier.charAt(0).toUpperCase()}${tier.slice(1)}`)
            .join(', '),
        };
      }),
    [isColor],
  );
  const started = (system: DesignSystem, from: string, skipped: number, adopt?: string) =>
    onStart({
      system,
      banner: `Draft from ${from}. Nothing is saved yet.`,
      skipped,
      ...(adopt ? { path: adopt } : {}),
    });

  async function runImport() {
    const target = path.trim();
    if (!DesignSystemRecordSchema.shape.path.safeParse(target).success) {
      setImportNote('Use a path inside the project, such as src/styles/tokens.css.');
      return;
    }
    setImporting(true);
    setImportNote(null);
    try {
      const answer = await importDesignSystem(source, {
        projectId,
        source: sourceId,
        path: target,
      });
      if (!live.current) return;
      if ('draft' in answer)
        started(
          answer.draft.system,
          target,
          answer.draft.skipped,
          sourceId === 'design-system' ? target : undefined,
        );
      else setImportNote(plainProblem(answer.next, target));
    } catch (failure) {
      if (live.current)
        setImportNote(failure instanceof Error ? failure.message : 'The file could not be read.');
    } finally {
      if (live.current) setImporting(false);
    }
  }

  async function describe() {
    setDescribing(true);
    setDescribeNote(null);
    try {
      const answer = await draftDesignSystem(source, projectId, description.trim());
      if (!live.current) return;
      if ('draft' in answer)
        onStart({
          system: answer.draft.system,
          banner: 'Draft from your description. Review every value before you save.',
          skipped: answer.draft.skipped,
        });
      else setDescribeNote(answer.next);
    } catch (failure) {
      if (live.current)
        setDescribeNote(
          failure instanceof Error ? failure.message : 'The draft could not be made.',
        );
    } finally {
      if (live.current) setDescribing(false);
    }
  }

  const way = (id: (typeof START_WAYS)[number]['id']) =>
    START_WAYS.find((value) => value.id === id) as (typeof START_WAYS)[number];
  const step = (number: number, id: (typeof START_WAYS)[number]['id']) => (
    <div className="ds-step-head">
      <span className="ds-step-number" aria-hidden="true">
        {number}
      </span>
      <div>
        <h3 id={`${ids}-${id}`}>{way(id).label}</h3>
        <p className="ds-hint">{way(id).text}</p>
      </div>
    </div>
  );
  return (
    <div className="ds-start">
      <p className="ds-start-lead">
        {projectName} has no design system yet. Once one is saved, every writing turn gets it, and
        the project scan finds values in your files that go around it.
      </p>
      <section className="ds-way" aria-labelledby={`${ids}-import`}>
        {step(1, 'import')}
        <div className="ds-step-body">
          {probeError ? (
            <p className="ds-field-error">{probeError}</p>
          ) : !probes ? (
            <p className="ds-hint" role="status">
              Looking for style files in this project.
            </p>
          ) : probes.length === 0 ? (
            <p className="ds-hint">No style files at the usual paths. Enter a path below.</p>
          ) : (
            <ul className="ds-found" aria-label="Files found in this project">
              {[
                ...probes.filter((probe) => 'draft' in probe),
                ...probes.filter((probe) => !('draft' in probe)),
              ].map((probe) =>
                'draft' in probe ? (
                  <li key={probe.path} className="ds-found-file">
                    <FileText size={14} aria-hidden="true" />
                    <code>{probe.path}</code>
                    <span className="ds-found-kind">
                      {sourceLabel(probe.source)}. {notMapped(probe.draft.skipped)}
                    </span>
                    <button
                      type="button"
                      className="button secondary"
                      aria-label={`Import ${probe.path}`}
                      onClick={() =>
                        started(
                          probe.draft.system,
                          probe.path,
                          probe.draft.skipped,
                          probe.source === 'design-system' ? probe.path : undefined,
                        )
                      }
                    >
                      Import
                    </button>
                  </li>
                ) : (
                  <li key={probe.path} className="is-problem">
                    <FileText size={14} aria-hidden="true" />
                    <code>{probe.path}</code>
                    <span className="ds-field-error">{probe.problem}</span>
                  </li>
                ),
              )}
            </ul>
          )}
          <form
            className="ds-import-form"
            onSubmit={(event) => {
              event.preventDefault();
              void runImport();
            }}
          >
            <div className="ds-field">
              <span className="ds-label" id={`${ids}-source`}>
                Source
              </span>
              <Select
                aria-labelledby={`${ids}-source`}
                value={sourceId}
                onChange={(event) => setSourceId(event.target.value as ImportSource)}
              >
                {IMPORT_SOURCES.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </Select>
            </div>
            <div className="ds-field">
              <label htmlFor={`${ids}-path`}>Path</label>
              <input
                id={`${ids}-path`}
                value={path}
                spellCheck={false}
                autoComplete="off"
                placeholder={IMPORT_SOURCES.find((item) => item.id === sourceId)?.example}
                aria-invalid={importNote ? true : undefined}
                aria-describedby={importNote ? `${ids}-import-note` : undefined}
                onChange={(event) => {
                  setPath(event.target.value);
                  setImportNote(null);
                }}
              />
            </div>
            <button type="submit" className="button secondary" disabled={importing || !path.trim()}>
              {importing ? 'Importing' : 'Import'}
            </button>
          </form>
          {importNote && (
            <p className="ds-field-error" id={`${ids}-import-note`} role="alert">
              {importNote}
            </p>
          )}
        </div>
      </section>
      <section className="ds-way" aria-labelledby={`${ids}-template`}>
        {step(2, 'template')}
        <div className="ds-step-body ds-templates">
          {templates.map((template) => (
            <button
              key={template.name}
              type="button"
              className="ds-template"
              onClick={() => started(template.system, template.from, 0)}
            >
              <span className="ds-template-head">
                <strong>{template.name}</strong>
                <span className="dp-count">{template.count} tokens</span>
                <span className="ds-template-use">Use</span>
              </span>
              <span className="ds-template-text">{template.text}</span>
              <span className="ds-template-swatches" aria-hidden="true">
                {template.colors.map((css) => (
                  <span
                    key={css}
                    className="ds-template-swatch"
                    style={{ '--ds-swatch': css } as CSSProperties}
                  />
                ))}
              </span>
              <span className="ds-template-tiers">{template.tiers}</span>
            </button>
          ))}
        </div>
      </section>
      <section className="ds-way" aria-labelledby={`${ids}-describe`}>
        {step(3, 'describe')}
        <div className="ds-step-body">
          <form
            className="ds-describe"
            onSubmit={(event) => {
              event.preventDefault();
              if (description.trim()) void describe();
            }}
          >
            <div className="ds-field">
              <label htmlFor={`${ids}-description`}>Describe colors, type and density.</label>
              <textarea
                id={`${ids}-description`}
                value={description}
                rows={3}
                maxLength={4000}
                aria-describedby={describeNote ? `${ids}-describe-note` : undefined}
                onChange={(event) => setDescription(event.target.value)}
              />
            </div>
            <button
              type="submit"
              className="button secondary"
              disabled={describing || !description.trim()}
            >
              <PenLine size={13} aria-hidden="true" />
              {describing ? 'Drafting' : 'Draft'}
            </button>
          </form>
          {describeNote && (
            <p className="ds-field-error" id={`${ids}-describe-note`} role="status">
              {describeNote}
            </p>
          )}
        </div>
      </section>
      <p className="ds-start-foot">
        <Info size={13} aria-hidden="true" />
        Nothing is saved until you save version 1. Version 1 starts in Report, so findings show and
        nothing is refused.
      </p>
    </div>
  );
}
