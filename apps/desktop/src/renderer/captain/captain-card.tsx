import type { ChatCatalogRead, ProjectPage } from '@crewkite/contracts';
import { useEffect, useId, useState } from 'react';
import { Select } from '../select.tsx';
import { modelChoices, SelectionFields } from '../settings/general-card.tsx';
import type { ThreadSource } from '../thread/commands.ts';
import { setCaptain } from './commands.ts';
import { goesTo, keepLabel, keepLevels } from './model.ts';
import { useCaptainSettings } from './use-captain.ts';
import '../thread/subagents.css';
import './captain.css';

/**
 * Captain's settings: whether it is on, the model it runs on, what it leaves for threads and the
 * projects it reads. It starts off, and it cannot be turned on before a model is picked, so no
 * provider is ever chosen for the person.
 */
export function CaptainCard({
  source,
  catalog,
  projects,
  onMoreProjects,
}: {
  source: ThreadSource;
  catalog: ChatCatalogRead | null;
  projects: ProjectPage['projects'];
  /** Reads the next page of projects. Null when every project is listed. */
  onMoreProjects: (() => void) | null;
}) {
  const ids = useId();
  const read = useCaptainSettings(source, true);
  const [settings, setSettings] = useState(read);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => setSettings(read), [read]);
  async function change(value: Parameters<typeof setCaptain>[1]) {
    setBusy(true);
    setNote(null);
    try {
      setSettings(await setCaptain(source, value));
    } catch (failure) {
      setNote(failure instanceof Error ? failure.message : 'The change was not saved.');
    } finally {
      setBusy(false);
    }
  }
  const family = settings?.selection?.family;
  return (
    <section className="st-card" aria-labelledby="settings-captain">
      <header className="st-card-head">
        <h2 id="settings-captain">Captain</h2>
        <span className="st-detail">{settings ? (settings.on ? 'On' : 'Off') : ''}</span>
      </header>
      <p className="st-note">
        Captain shows where every project's threads stand and answers questions about them. It can
        suggest a message or a new thread, and nothing it suggests happens until you click it. It
        cannot answer a permission, accept, push or merge.
      </p>
      <div className="st-rows">
        <div className="st-row">
          <label className="st-field" htmlFor={`${ids}-model`}>
            <span className="st-name">Provider and model</span>
            <small className="st-hint">
              {family
                ? `Each question sends ${goesTo(family)} your project and thread names, where each thread stands, short quotes from its last messages, what each provider has left and your recent questions here.`
                : 'Pick this first. Captain runs on this model alone, on the first account you signed in with.'}
            </small>
          </label>
          <div className="st-controls">
            <SelectionFields
              id={`${ids}-model`}
              choices={modelChoices(catalog)}
              value={settings?.selection ?? null}
              autoText={settings?.selection ? undefined : 'Pick a model'}
              onChange={(selection) => selection && void change({ selection })}
            />
          </div>
        </div>
        <Switch
          id={`${ids}-on`}
          name="Turn Captain on"
          text={
            settings?.selection
              ? 'Captain appears in the sidebar. The list of threads costs nothing. A question uses the provider you picked.'
              : 'Pick a model first.'
          }
          checked={settings?.on ?? false}
          disabled={busy || !settings?.selection}
          onChange={(on) => void change({ on })}
        />
        {family !== 'local' && (
          <div className="st-row">
            <label className="st-field" htmlFor={`${ids}-keep`}>
              <span className="st-name">Leave for threads</span>
              <small className="st-hint">
                Captain stops taking questions when its provider has this much left. At a limit it
                waits for the reset. It never moves to another provider and spends no credits.
              </small>
            </label>
            <div className="st-controls">
              <Select
                id={`${ids}-keep`}
                value={String(settings?.keep ?? 0)}
                disabled={busy || !settings}
                onChange={(event) => void change({ keep: Number(event.target.value) })}
              >
                {keepLevels(settings?.keep ?? 0).map((percent) => (
                  <option key={percent} value={percent}>
                    {keepLabel(percent)}
                  </option>
                ))}
              </Select>
            </div>
          </div>
        )}
        {settings && projects.length > 0 && (
          <fieldset className="cp-projects">
            <legend className="st-name">Projects Captain reads</legend>
            <small className="st-hint">
              A project you turn off is left out of the list and of everything Captain sends. Past
              questions that covered it are not sent again. A project you add later is read until
              you turn it off here.
            </small>
            {projects.map(({ id, name }) => (
              <Switch
                key={id}
                id={`${ids}-${id}`}
                name={name}
                checked={!settings.hidden.includes(id)}
                disabled={busy}
                onChange={(shown) => void change({ project: { projectId: id, hidden: !shown } })}
              />
            ))}
            {onMoreProjects && (
              <button type="button" className="button secondary" onClick={onMoreProjects}>
                Show more projects
              </button>
            )}
          </fieldset>
        )}
        {note && (
          <p className="st-hint" role="status">
            {note}
          </p>
        )}
      </div>
    </section>
  );
}

function Switch({
  id,
  name,
  text,
  checked,
  disabled,
  onChange,
}: {
  id: string;
  name: string;
  text?: string;
  checked: boolean;
  disabled: boolean;
  onChange: (on: boolean) => void;
}) {
  const row = (
    <label className="sa-switch" htmlFor={id}>
      <input
        id={id}
        type="checkbox"
        role="switch"
        checked={checked}
        aria-checked={checked}
        aria-describedby={text ? `${id}-text` : undefined}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span>{name}</span>
    </label>
  );
  return text ? (
    <div className="st-row">
      <div className="st-field">
        {row}
        <small className="st-hint" id={`${id}-text`}>
          {text}
        </small>
      </div>
    </div>
  ) : (
    row
  );
}
