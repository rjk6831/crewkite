import type { DesktopSource } from '@crewkite/client';
import {
  type DesignPreview,
  type DesignScreenshots,
  MAX_PREVIEW_VIEWS,
  SetDesignPreviewPayloadSchema,
} from '@crewkite/contracts';
import { Plus, RefreshCw, Trash2 } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { shortTime } from '../format-time.ts';
import { run, type ThreadSource } from '../thread/commands.ts';

export function useDesignScreenshots(
  capture: DesktopSource['captureDesignScreenshots'],
  projectId: string,
  preview: DesignPreview | null,
) {
  const key = JSON.stringify(preview);
  const [answer, setAnswer] = useState<{ key: string; shots: DesignScreenshots } | null>(null);
  const [failure, setFailure] = useState<{ key: string; text: string } | null>(null);
  const [running, setRunning] = useState(false);
  return {
    shots: answer?.key === key ? answer.shots : null,
    failure: failure?.key === key ? failure.text : null,
    running,
    refresh:
      capture && preview
        ? async () => {
            setRunning(true);
            setFailure(null);
            try {
              const shots = await capture({
                projectId,
                expected: { url: preview.url, views: preview.views },
              });
              setAnswer({ key, shots });
            } catch (error) {
              const text =
                error instanceof Error ? error.message : 'The preview could not be captured.';
              setFailure({ key, text });
            } finally {
              setRunning(false);
            }
          }
        : null,
  };
}

type ScreenshotState = ReturnType<typeof useDesignScreenshots>;
type PreviewSource = ThreadSource & Pick<DesktopSource, 'captureDesignScreenshots'>;
type View = DesignPreview['views'][number];

export function ProjectViews({
  source,
  projectId,
  preview,
  shots,
  saved,
  onChange,
}: {
  source: PreviewSource;
  projectId: string;
  preview: DesignPreview | null;
  shots: ScreenshotState;
  saved: boolean;
  onChange: () => Promise<unknown>;
}) {
  const settingsId = useId();
  const [picked, setPicked] = useState<string | null>(null);
  const captured = shots.shots?.views.find((view) => view.status === 'captured');
  const view =
    preview?.views.find(({ name }) => name === (picked ?? captured?.name)) ?? preview?.views[0];
  const result = shots.shots?.views.find(({ name }) => name === view?.name);
  return (
    <section className="pv-project">
      <div className="pv-project-head">
        <h3>Project views</h3>
        {shots.refresh && (
          <button
            type="button"
            className="button secondary"
            disabled={shots.running}
            onClick={() => void shots.refresh?.()}
          >
            <RefreshCw size={13} aria-hidden="true" />
            {shots.running ? 'Capturing' : 'Refresh'}
          </button>
        )}
      </div>
      {!saved ? (
        <p className="ds-hint">Save a design system to configure project views.</p>
      ) : (
        <>
          {preview ? (
            <p className="ds-hint">
              {captured ? (
                <code>{preview.url}</code>
              ) : (
                <>
                  Start the preview at <code>{preview.url}</code>, then select Refresh.
                </>
              )}
            </p>
          ) : (
            <p className="ds-hint">Add views served by your local preview.</p>
          )}
          {preview && !source.captureDesignScreenshots && (
            <p className="ds-hint">Screenshot capture needs the desktop app.</p>
          )}
          <PreviewSettings
            key={JSON.stringify(preview)}
            source={source}
            projectId={projectId}
            preview={preview}
            summaryId={settingsId}
            disabled={shots.running}
            onChange={onChange}
          />
        </>
      )}
      {shots.failure && (
        <p className="ds-field-error" role="alert">
          {shots.failure}
        </p>
      )}
      <div role="status" className="ds-sr">
        {shots.running
          ? 'Capturing the declared views.'
          : shots.shots && 'Preview refresh finished.'}
      </div>
      {shots.shots && (
        <p className="ds-hint">
          Last refresh <time dateTime={shots.shots.at}>{shortTime(shots.shots.at)}</time>.
        </p>
      )}
      {preview && view && (
        <>
          {result && (
            <figure className="pv-shot">
              <figcaption className="pv-shot-label">
                <strong>{view.name}</strong>
                <code className="pv-view-path">{view.path}</code>
              </figcaption>
              {result.status === 'captured' ? (
                <img
                  alt={`Screenshot of ${view.name}`}
                  src={`data:image/png;base64,${result.png}`}
                />
              ) : (
                <p className="pv-shot-error">{result.reason}</p>
              )}
            </figure>
          )}
          <fieldset className="pv-shots">
            <legend className="ds-sr">Choose a preview view</legend>
            {preview.views.map(({ name, path }) => {
              const thumbnail = shots.shots?.views.find((item) => item.name === name);
              return (
                <button
                  type="button"
                  key={name}
                  className="button secondary pv-shot-thumb"
                  aria-pressed={name === view.name}
                  onClick={() => setPicked(name)}
                >
                  {thumbnail?.status === 'captured' && (
                    <img alt="" src={`data:image/png;base64,${thumbnail.png}`} />
                  )}
                  <strong>{name}</strong>
                  <code>{path}</code>
                </button>
              );
            })}
          </fieldset>
        </>
      )}
    </section>
  );
}

const emptyView = () => ({ name: '', path: '/' });

function PreviewSettings({
  source,
  projectId,
  preview,
  summaryId,
  disabled,
  onChange,
}: {
  source: ThreadSource;
  projectId: string;
  preview: DesignPreview | null;
  summaryId: string;
  disabled: boolean;
  onChange: () => Promise<unknown>;
}) {
  const details = useRef<HTMLDetailsElement>(null);
  const counter = useRef(0);
  const [fields, setFields] = useState(
    (preview?.views ?? [emptyView()]).map((view, index) => ({ id: index, ...view })),
  );
  const [url, setUrl] = useState(preview?.url ?? '');
  const [command, setCommand] = useState(preview?.command ?? '');
  const [saving, setSaving] = useState(false);
  const [issue, setIssue] = useState<string | null>(null);

  function edit(id: number, patch: Partial<View>) {
    setFields((rows) => rows.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  }
  async function save(value: DesignPreview | null) {
    const parsed = SetDesignPreviewPayloadSchema.safeParse({ projectId, preview: value });
    if (!parsed.success) {
      const error = parsed.error.issues[0];
      const path = error?.path ?? [];
      setIssue(
        path[1] === 'views' && path[3] === 'name'
          ? `Use lower-case letters, numbers or hyphens for view ${Number(path[2]) + 1}'s name.`
          : (error?.message ?? 'Check the preview settings.'),
      );
      return;
    }
    setSaving(true);
    setIssue(null);
    try {
      await run(source, 'SetDesignPreview', parsed.data);
      if (details.current) details.current.open = false;
      await onChange();
      requestAnimationFrame(() => document.getElementById(summaryId)?.focus());
    } catch (error) {
      setIssue(error instanceof Error ? error.message : 'The preview settings did not save.');
      if (details.current) details.current.open = true;
    } finally {
      setSaving(false);
    }
  }

  return (
    <details
      className="pv-settings"
      ref={details}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !event.currentTarget.open) return;
        event.stopPropagation();
        event.currentTarget.open = false;
        document.getElementById(summaryId)?.focus();
      }}
    >
      <summary id={summaryId}>Configure views</summary>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save({
            command: command.trim(),
            url: url.trim(),
            views: fields.map(({ name, path }) => ({ name: name.trim(), path: path.trim() })),
          });
        }}
      >
        <fieldset disabled={disabled || saving} className="pv-fields">
          <label>
            Local preview address
            <input
              type="url"
              placeholder="http://127.0.0.1:5173"
              required
              maxLength={200}
              value={url}
              onChange={(event) => setUrl(event.target.value)}
            />
          </label>
          <label>
            Preview command for screenshot reviews
            <input
              required
              maxLength={500}
              placeholder="pnpm dev"
              value={command}
              onChange={(event) => setCommand(event.target.value)}
            />
          </label>
          <p className="ds-hint">The review runs this command in its thread copy after approval.</p>
          {fields.map((row, index) => (
            <fieldset className="pv-view-fields" key={row.id}>
              <legend>View {index + 1}</legend>
              <label>
                Name
                <input
                  required
                  maxLength={40}
                  value={row.name}
                  onChange={(event) => edit(row.id, { name: event.target.value })}
                />
              </label>
              <label>
                Path
                <input
                  required
                  maxLength={500}
                  value={row.path}
                  onChange={(event) => edit(row.id, { path: event.target.value })}
                />
              </label>
              {fields.length > 1 && (
                <button
                  type="button"
                  className="dp-link"
                  onClick={() => setFields(fields.filter(({ id }) => id !== row.id))}
                >
                  <Trash2 size={12} aria-hidden="true" /> Remove view {index + 1}
                </button>
              )}
            </fieldset>
          ))}
          <div className="pv-settings-actions">
            <button
              type="button"
              className="dp-link"
              disabled={fields.length >= MAX_PREVIEW_VIEWS}
              onClick={() => {
                const id = ++counter.current + MAX_PREVIEW_VIEWS;
                setFields([...fields, { id, ...emptyView() }]);
              }}
            >
              <Plus size={12} aria-hidden="true" /> Add view
            </button>
            {preview && (
              <button type="button" className="dp-link" onClick={() => void save(null)}>
                Clear views
              </button>
            )}
            <button type="submit" className="button secondary">
              {saving ? 'Saving' : 'Save views'}
            </button>
          </div>
        </fieldset>
        {issue && (
          <p className="ds-field-error" role="alert">
            {issue}
          </p>
        )}
      </form>
    </details>
  );
}
