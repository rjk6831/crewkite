import {
  allowsSubagents,
  type ChatCatalogRead,
  ChatCrewRoleSchema,
  type ChatFlightMode,
  type ChatModelSelection,
  MAX_CREW_BUILDERS,
  SAVED_CREWS_MAX,
} from '@crewkite/contracts';
import { Pencil, Plus, RotateCw, Trash2, X } from 'lucide-react';
import { type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Dialog } from '../components.tsx';
import { run, type ThreadSource } from '../thread/commands.ts';
import { defaultSelection } from '../thread/model-picker.tsx';
import { InfoMark, RoleInfo } from '../thread/role-info.tsx';
import { SubagentSwitch } from '../thread/subagent-switch.tsx';
import {
  type CrewLoad,
  deleteCrew,
  onCrewLoad,
  readCrewLoad,
  reloadCrews,
  saveCrew,
  setDefaultCrew,
} from './crew-store.ts';
import { modelChoices, SelectionFields } from './general-card.tsx';
import {
  addBuilder,
  type BuilderCrew,
  type BuilderSlot,
  builderPlace,
  type CrewChoice,
  type CrewMemberPin,
  type CrewPreset,
  changeBuilder,
  crewChoices,
  crewFromPreset,
  crewNameProblem,
  crewPresetHints,
  crewRoleNames,
  flightModeInfo,
  flightModes,
  type NamedBuilder,
  onCrewChoices,
  preferredSelection,
  readCrewPresets,
  readDefaultCrew,
  readProjectCrews,
  readSavedCrews,
  readThreadDefaults,
  removeBuilder,
  renameBuilder,
  type SavedCrew,
  type SelectionOf,
  savedCrewId,
  savedCrewsLoaded,
  tieredSteps,
  writeCrewPresets,
  writeProjectCrew,
} from './preferences.ts';
import '../thread/crew.css';
import { Select } from '../select.tsx';

const presetId = (name: string) => name.toLowerCase().replace(/\s+/g, '-');
// The fixer and the orchestrator are the builder's model unless the person pins another. A
// builder beside the first one takes another family, so the two can build at once.
export const autoLabel = (role: string) =>
  role === 'builder'
    ? "The thread's model"
    : role === 'fixer' || role === 'orchestrator'
      ? 'Same as the builder'
      : 'Another connected family';
const namedAuto = autoLabel('named');

/**
 * One builder's name. The field saves on Enter or when it loses focus. A name the contract
 * refuses stays in the field, marked invalid with the refusal under it, until the next edit.
 * Escape goes back to the saved name.
 */
function BuilderName({
  id,
  label,
  value,
  onCommit,
  onProblem,
}: {
  id: string;
  label: ReactNode;
  value: string;
  /** Saves the name, or returns why it cannot be saved. */
  onCommit: (name: string) => string | null;
  /** Hears each time the field starts or stops holding a refused name. */
  onProblem: (problem: string | null) => void;
}) {
  const [text, setText] = useState(value);
  const [problem, setProblem] = useState<string | null>(null);
  const report = useRef(onProblem);
  report.current = onProblem;
  const show = (next: string | null) => {
    setProblem(next);
    report.current(next);
  };
  // A name saved elsewhere, or a row that moved up after a removal, shows as it is now.
  useEffect(() => {
    setText(value);
    setProblem(null);
    report.current(null);
  }, [value]);
  // A row that goes away holds no refused name.
  useEffect(() => () => report.current(null), []);
  const commit = () => {
    if (text.trim() === value) {
      setText(value);
      show(null);
      return;
    }
    show(onCommit(text));
  };
  return (
    <label className="crew-builder-name" htmlFor={id}>
      {label}
      <input
        id={id}
        value={text}
        maxLength={24}
        autoComplete="off"
        spellCheck={false}
        aria-invalid={problem ? true : undefined}
        aria-describedby={problem ? `${id}-problem` : undefined}
        onChange={(event) => {
          setText(event.target.value);
          if (problem) show(null);
        }}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            commit();
          } else if (event.key === 'Escape' && text !== value) {
            event.preventDefault();
            setText(value);
            show(null);
          }
        }}
      />
      {problem && (
        <small id={`${id}-problem`} className="crew-builder-problem" role="alert">
          {problem}
        </small>
      )}
    </label>
  );
}

/**
 * The builder's name and the named builders beside it, for any crew editor: a thread's crew, a
 * saved crew, a preset or a recipe's crew. Each named builder has a name, a model, an effort and
 * its subagent switch. A crew holds MAX_CREW_BUILDERS builders at most. Each edit reaches
 * `onChange` as a function of the crew, so an editor whose crew is still on its way applies it to
 * the crew it sent last. Every crew an edit returns holds the contract's crew rules.
 */
export function NamedBuilders<C extends BuilderCrew<ChatModelSelection | null>>({
  id,
  crew,
  choices,
  newSelection,
  autoText,
  addClass,
  scope,
  status,
  describedBy,
  onPending,
  onChange,
}: {
  id: string;
  crew: C;
  choices: ReturnType<typeof modelChoices>;
  /** The model a new builder starts on. Null on a saved crew or preset picks one per thread. */
  newSelection: SelectionOf<C>;
  /** The choice a builder with no model shows. Only a saved crew or preset offers it. */
  autoText?: string;
  /** The Add builder button's class, so it matches the buttons beside it. */
  addClass: string;
  /** Goes before each control's name for a screen reader, where several crews share a page. */
  scope?: string;
  /**
   * A line under a named builder's model: what it does now on a thread's crew, or why it cannot
   * take a turn on a recipe's.
   */
  status?: (name: string) => ReactNode;
  /** The ids of the lines under a named builder that describe it, such as its status. */
  describedBy?: (name: string) => string | undefined;
  /** Hears whether any name field holds a refused name, so a form can hold its Save. */
  onPending?: (pending: boolean) => void;
  onChange: (edit: (crew: C) => C) => void;
}) {
  const builders: NamedBuilder<ChatModelSelection | null>[] = crew.builders ?? [];
  const member = crew.members.find((value) => value.role === 'builder');
  const full = 1 + builders.length >= MAX_CREW_BUILDERS;
  // An added row takes focus, and a removed one hands it to the row that moved up or to Add. A
  // thread's crew draws the row once the controller answers, so the target waits until then.
  const focus = useRef<string | null>(null);
  useLayoutEffect(() => {
    const target = focus.current && document.getElementById(focus.current);
    if (!target) return;
    focus.current = null;
    target.focus();
  });
  const refused = useRef(new Set<string>());
  const held = (field: string) => (problem: string | null) => {
    const before = refused.current.size > 0;
    if (problem) refused.current.add(field);
    else refused.current.delete(field);
    if (before !== refused.current.size > 0) onPending?.(!before);
  };
  // A thread's crew can move on before these rows redraw, so an edit finds its builder first.
  const edit = (index: number, change: (current: C, at: number) => C) => {
    const shown = builders.map((value) => value.name);
    onChange((current) => {
      const at = builderPlace(shown, index, current);
      return at < 0 ? current : change(current, at);
    });
  };
  const rename = (slot: BuilderSlot, typed: string) => {
    const { problem } = renameBuilder(crew, slot, typed);
    if (problem) return problem;
    const apply = (current: C, at: BuilderSlot) => {
      const next = renameBuilder(current, at, typed);
      return next.problem ? current : next.crew;
    };
    if (slot === 'member') onChange((current) => apply(current, 'member'));
    else edit(slot, apply);
    return null;
  };
  const scoped = (text: string) => (scope ? `${scope} ${text}` : text);
  return (
    <div className="crew-builders">
      <BuilderName
        id={`${id}-name`}
        label={
          <span>
            {scope && <span className="th-sr">{scope} </span>}
            Builder name
          </span>
        }
        value={member?.name ?? ''}
        onCommit={(typed) => rename('member', typed)}
        onProblem={held(`${id}-name`)}
      />
      {builders.map((builder, index) => {
        const field = `${id}-${index}`;
        return (
          <fieldset
            // A row has no ID of its own. One that moves up takes the next one's values.
            // biome-ignore lint/suspicious/noArrayIndexKey: the place is the row's identity
            key={index}
            className="crew-builder"
            aria-label={scoped(`Builder ${builder.name}`)}
            aria-describedby={describedBy?.(builder.name)}
          >
            <BuilderName
              id={`${field}-name`}
              label={
                <span>
                  Name<span className="th-sr"> of {scoped(`builder ${index + 2}`)}</span>
                </span>
              }
              value={builder.name}
              onCommit={(typed) => rename(index, typed)}
              onProblem={held(`${field}-name`)}
            />
            <span className="crew-builder-pick">
              <SelectionFields
                id={field}
                label={scoped(`${builder.name} model`)}
                effortLabel={scoped(`${builder.name} effort`)}
                choices={choices}
                value={builder.selection}
                autoText={autoText}
                onChange={(selection) => {
                  if (selection || autoText !== undefined)
                    edit(index, (current, at) =>
                      changeBuilder(current, at, { selection: selection as SelectionOf<C> }),
                    );
                }}
              />
              <SubagentSwitch
                id={`${field}-subagents`}
                role={scoped(`builder ${builder.name}`)}
                family={builder.selection?.family ?? null}
                checked={allowsSubagents(builder, builder.selection?.family)}
                onChange={(allowSubagents) =>
                  edit(index, (current, at) => changeBuilder(current, at, { allowSubagents }))
                }
              />
              <button
                type="button"
                className="icon-button"
                aria-label={`Remove ${scoped(`builder ${builder.name}`)}`}
                title={`Remove builder ${builder.name}`}
                onClick={() => {
                  focus.current = index + 1 < builders.length ? `${field}-name` : `${id}-add`;
                  edit(index, removeBuilder);
                }}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </span>
            {status?.(builder.name)}
          </fieldset>
        );
      })}
      <span className="crew-builders-add">
        <button
          id={`${id}-add`}
          type="button"
          className={addClass}
          disabled={full}
          aria-describedby={full ? `${id}-full` : undefined}
          onClick={() => {
            focus.current = `${id}-${builders.length}-name`;
            onChange((current) => addBuilder(current, newSelection));
          }}
        >
          <Plus size={13} aria-hidden="true" />
          Add builder
        </button>
        {full && (
          <small id={`${id}-full`} className="crew-builders-hint">
            A crew holds up to {MAX_CREW_BUILDERS} builders.
          </small>
        )}
      </span>
    </div>
  );
}

const readChoices = () => ({
  choices: crewChoices(),
  defaultId: readDefaultCrew(),
  projects: readProjectCrews(),
  saved: readSavedCrews(),
  loaded: savedCrewsLoaded(),
});

/** Where the read of the saved crews stands. */
function useCrewLoad(): CrewLoad {
  const [state, setState] = useState(readCrewLoad);
  useEffect(() => onCrewLoad(() => setState(readCrewLoad())), []);
  return state;
}

/** The crews a thread can start from, read again whenever a saved crew or a default changes. */
export function useCrewChoices() {
  const [state, setState] = useState(readChoices);
  useEffect(() => onCrewChoices(() => setState(readChoices())), []);
  return state;
}

/** One select of the built-in presets and the saved crews. */
export function CrewSelect({
  id,
  label,
  value,
  choices,
  placeholder,
  extra,
  disabled,
  onChange,
}: {
  id?: string;
  label?: string;
  value: string;
  choices: readonly CrewChoice[];
  /** A first entry for a value no choice has, such as a thread with no crew yet. */
  placeholder?: string;
  /** An entry above the crews, such as "Use the default crew". */
  extra?: { value: string; label: string };
  disabled?: boolean;
  onChange: (id: string) => void;
}) {
  const presets = choices.filter((choice) => choice.id.startsWith('preset:'));
  const saved = choices.filter((choice) => choice.id.startsWith('saved:'));
  const known = choices.some((choice) => choice.id === value) || extra?.value === value;
  return (
    <Select
      id={id}
      aria-label={label}
      value={known ? value : ''}
      disabled={disabled}
      title={choices.find((choice) => choice.id === value)?.hint}
      onChange={(event) => event.target.value && onChange(event.target.value)}
    >
      {!known && (
        <option value="" disabled>
          {placeholder ?? 'Pick a crew'}
        </option>
      )}
      {extra && <option value={extra.value}>{extra.label}</option>}
      <optgroup label="Presets">
        {presets.map((choice) => (
          <option key={choice.id} value={choice.id} title={choice.hint}>
            {choice.name}
          </option>
        ))}
      </optgroup>
      {saved.length > 0 && (
        <optgroup label="Saved crews">
          {saved.map((choice) => (
            <option key={choice.id} value={choice.id} title={choice.hint}>
              {choice.name}
            </option>
          ))}
        </optgroup>
      )}
    </Select>
  );
}

/**
 * Build or edit a saved crew: which roles it has, the model and effort of each (or a pick when a
 * thread starts), the subagent switch, the builders beside the first, the flight mode and a name.
 */
export function CrewDialog({
  catalog,
  initial,
  saved,
  onSave,
  onClose,
}: {
  catalog: ChatCatalogRead | null;
  /** The crew to edit. Null builds a new one. */
  initial: SavedCrew | null;
  saved: readonly SavedCrew[];
  onSave: (crew: SavedCrew) => void;
  onClose: () => void;
}) {
  const idBase = useId();
  const [name, setName] = useState(initial?.name ?? '');
  const [roles, setRoles] = useState<BuilderCrew<ChatModelSelection | null>>(() => ({
    members: initial?.members ?? [{ role: 'builder', selection: null }],
    ...(initial?.builders ? { builders: initial.builders } : {}),
  }));
  const { members } = roles;
  const setMembers = (change: (current: CrewMemberPin[]) => CrewMemberPin[]) =>
    setRoles((current) => ({ ...current, members: change(current.members) }));
  const [flightMode, setFlightMode] = useState<ChatFlightMode>(initial?.flightMode ?? 'manual');
  const [tried, setTried] = useState(false);
  // A builder name the contract refused stays in its field until it is fixed, so Save waits.
  const [heldName, setHeldName] = useState(false);
  const choices = modelChoices(catalog);
  const problem = crewNameProblem(name, saved, initial?.id ?? null);
  const mode = flightModes.find(({ id }) => id === flightMode) ?? flightModes[0];
  const update = (role: CrewMemberPin['role'], change: Partial<CrewMemberPin>) =>
    setMembers((current) =>
      current.map((member) => (member.role === role ? { ...member, ...change } : member)),
    );
  const include = (role: CrewMemberPin['role'], on: boolean) =>
    setMembers((current) =>
      on
        ? ChatCrewRoleSchema.options.flatMap((value) => {
            const member = current.find((item) => item.role === value);
            return member ? [member] : value === role ? [{ role, selection: null }] : [];
          })
        : current.filter((member) => member.role !== role),
    );
  function save() {
    setTried(true);
    if (problem || heldName) return;
    onSave({ id: initial?.id ?? savedCrewId(), name: name.trim(), ...roles, flightMode });
  }
  return (
    <Dialog title={initial ? 'Edit crew' : 'New crew'} onClose={onClose} wide>
      <form
        className="crew-dialog"
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <div className="crew-dialog-body">
          <label className="crew-dialog-field" htmlFor={`${idBase}-name`}>
            <span className="st-name">Name</span>
            <input
              id={`${idBase}-name`}
              value={name}
              maxLength={60}
              placeholder="Review heavy"
              aria-invalid={tried && !!problem}
              aria-describedby={tried && problem ? `${idBase}-name-problem` : undefined}
              onChange={(event) => setName(event.target.value)}
            />
            {tried && problem && (
              <small className="crew-dialog-problem" id={`${idBase}-name-problem`} role="alert">
                {problem}
              </small>
            )}
          </label>
          <fieldset className="crew-dialog-roles">
            <legend className="st-name">Roles</legend>
            <small className="st-hint">
              The builder is in every crew, and up to two named builders can work beside it. A role
              left on its automatic choice gets a model when a thread starts from the crew, so the
              crew still works after a provider disconnects.
            </small>
            {ChatCrewRoleSchema.options.map((role) => {
              const member = members.find((item) => item.role === role);
              const field = `${idBase}-${role}`;
              return (
                <div key={role} className="crew-dialog-role">
                  <span className="role-name">
                    <label className="sa-switch" htmlFor={`${field}-in`}>
                      <input
                        id={`${field}-in`}
                        type="checkbox"
                        checked={!!member}
                        disabled={role === 'builder'}
                        onChange={(event) => include(role, event.target.checked)}
                      />
                      <span>{crewRoleNames[role]}</span>
                    </label>
                    <RoleInfo of={role} />
                  </span>
                  {member ? (
                    <span className="st-crew-pick">
                      <SelectionFields
                        id={field}
                        label={`${crewRoleNames[role]} model`}
                        effortLabel={`${crewRoleNames[role]} effort`}
                        choices={choices}
                        value={member.selection}
                        autoText={autoLabel(role)}
                        onChange={(selection) => update(role, { selection })}
                      />
                      <SubagentSwitch
                        id={`${field}-subagents`}
                        role={crewRoleNames[role]}
                        family={member.selection?.family ?? null}
                        checked={allowsSubagents(member, member.selection?.family)}
                        onChange={(allowSubagents) => update(role, { allowSubagents })}
                      />
                    </span>
                  ) : (
                    <span className="st-hint">
                      {role === 'fixer' && members.some((item) => item.role === 'reviewer')
                        ? 'Not in this crew. The builder fixes the findings.'
                        : 'Not in this crew'}
                    </span>
                  )}
                  {role === 'builder' && (
                    <NamedBuilders
                      id={`${field}-builders`}
                      crew={roles}
                      choices={choices}
                      newSelection={null}
                      autoText={namedAuto}
                      addClass="button secondary"
                      onPending={setHeldName}
                      onChange={setRoles}
                    />
                  )}
                </div>
              );
            })}
          </fieldset>
          <label className="crew-dialog-field" htmlFor={`${idBase}-mode`}>
            <span className="role-name st-name">
              Flight mode <InfoMark {...flightModeInfo[flightMode]} />
            </span>
            <Select
              id={`${idBase}-mode`}
              value={flightMode}
              title={mode.title}
              onChange={(event) => setFlightMode(event.target.value as ChatFlightMode)}
            >
              {flightModes.map((item) => (
                <option key={item.id} value={item.id} title={item.title}>
                  {item.label}
                </option>
              ))}
            </Select>
            <small className="st-hint">{mode.title}</small>
          </label>
        </div>
        <div className="dialog-footer">
          <button type="button" className="button secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="button primary">
            Save crew
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function SoloReviewSwitch({ source }: { source: ThreadSource }) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    run(source, 'ReadSavedCrews', {}).then(
      ({ data }) => {
        if (!live) return;
        if (data?.kind === 'saved-crews') setEnabled(data.soloReview ?? true);
        else setError('Solo self-review is unavailable.');
      },
      () => live && setError('Could not read Solo self-review. Open Settings again.'),
    );
    return () => {
      live = false;
    };
  }, [source]);

  async function save(next: boolean) {
    setSaving(true);
    setError(null);
    try {
      await run(source, 'SetDefaultCrew', { soloReview: next });
      setEnabled(next);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The change was not saved.');
    } finally {
      setSaving(false);
    }
  }

  if (enabled === null)
    return error ? <p role="alert">{error}</p> : <p role="status">Reading Solo self-review.</p>;

  return (
    <div className="st-row">
      <div className="st-field">
        <label className="sa-switch">
          <input
            type="checkbox"
            role="switch"
            aria-describedby="solo-review-hint"
            aria-checked={enabled}
            checked={enabled}
            disabled={saving}
            onChange={(event) => void save(event.target.checked)}
          />
          <span>Solo self-review</span>
        </label>
        <small className="st-hint" id="solo-review-hint">
          In Balanced and Glide, a Solo turn that changes files adds one read-only review on the
          same model and up to one fix. This applies to the desktop and CLI.
        </small>
        {error && <small role="alert">{error}</small>}
      </div>
    </div>
  );
}

function TieredSteps({ preset, catalog }: { preset: CrewPreset; catalog: ChatCatalogRead | null }) {
  const model = preferredSelection(catalog) ?? defaultSelection(catalog);
  const crew = catalog && crewFromPreset(preset, catalog, model, readThreadDefaults().handoffMode);
  return (
    <div className="st-controls st-crew">
      <small className="st-hint">
        {crew
          ? 'Efforts with the current defaults. Models are picked when the thread starts.'
          : 'Target efforts. Connect a family to see which efforts its models support.'}
      </small>
      {tieredSteps(crew, catalog).map(([step, value]) => (
        <div key={step} className="st-crew-role">
          <span className="role-name">{step}</span>
          <span>{value}</span>
        </div>
      ))}
    </div>
  );
}

/**
 * Crews in Settings: the crew new threads start with, a project's own crew, the built-in presets
 * and the crews the person saved.
 */
export function CrewsCard({
  catalog,
  projects,
  source,
}: {
  source?: ThreadSource;
  catalog: ChatCatalogRead | null;
  projects: readonly { id: string; name: string }[];
}) {
  const { choices, defaultId, projects: projectCrews, saved, loaded } = useCrewChoices();
  const load = useCrewLoad();
  const [presets, setPresets] = useState<CrewPreset[]>(() => readCrewPresets());
  const [editing, setEditing] = useState<SavedCrew | 'new' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // One project at a time, so the row stays one line however many projects there are.
  const [projectId, setProjectId] = useState<string | null>(null);
  const project = projects.find((value) => value.id === projectId) ?? projects[0];
  // The controller keeps saved crews and the default. A change it refuses leaves the list as it
  // was and says why.
  async function change(work: () => Promise<void>): Promise<boolean> {
    try {
      await work();
      setProblem(null);
      return true;
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : 'The change was not saved.');
      return false;
    }
  }
  const choicesOfModels = modelChoices(catalog);
  const put = (changed: CrewPreset) => {
    const next = presets.map((preset) => (preset.name === changed.name ? changed : preset));
    setPresets(next);
    writeCrewPresets(next);
  };
  const pin = (
    preset: CrewPreset,
    role: string,
    change: Partial<Pick<CrewMemberPin, 'selection' | 'allowSubagents'>>,
  ) =>
    put({
      ...preset,
      members: preset.members.map((member) =>
        member.role === role ? { ...member, ...change } : member,
      ),
    });
  // The controller hands the default back to Solo when it named the crew. A project crew that
  // named it follows the default again.
  async function remove(crew: SavedCrew) {
    if (!(await change(() => deleteCrew(crew.id)))) return;
    for (const [project, id] of Object.entries(projectCrews))
      if (id === `saved:${crew.id}`) writeProjectCrew(project, null);
  }
  const defaultName = choices.find((choice) => choice.id === defaultId)?.name ?? 'Solo';
  return (
    <section className="st-card" aria-labelledby="settings-crews">
      <header className="st-card-head">
        <h2 id="settings-crews">Crews</h2>
        <span className="st-detail">Who runs each step of a thread</span>
      </header>
      <div className="st-rows">
        <div className="st-row">
          <label className="st-field" htmlFor="settings-default-crew">
            <span className="st-name">Default crew for new threads</span>
            <small className="st-hint">
              A project below can start with another. Each thread can change it under Crew in the
              inspector.
            </small>
          </label>
          <div className="st-controls">
            <CrewSelect
              id="settings-default-crew"
              value={defaultId}
              choices={choices}
              onChange={(id) => void change(() => setDefaultCrew(id))}
            />
          </div>
        </div>
        {problem && (
          <p className="st-note" role="alert">
            {problem}
          </p>
        )}
        {source && <SoloReviewSwitch source={source} />}
        {project && (
          <div className="st-row">
            <span className="st-field">
              <span className="st-name">Project crews</span>
              <small className="st-hint">New threads in a project start with its crew.</small>
            </span>
            <div className="st-controls">
              <Select
                aria-label="Project"
                value={project.id}
                onChange={(event) => setProjectId(event.target.value)}
              >
                {projects.map((value) => {
                  const own = projectCrews[value.id];
                  const name = own && choices.find((choice) => choice.id === own)?.name;
                  return (
                    <option key={value.id} value={value.id}>
                      {name ? `${value.name} (${name})` : value.name}
                    </option>
                  );
                })}
              </Select>
              <CrewSelect
                label={`Crew for ${project.name}`}
                value={projectCrews[project.id] ?? 'default'}
                extra={{ value: 'default', label: `Default (${defaultName})` }}
                choices={choices}
                onChange={(id) => writeProjectCrew(project.id, id === 'default' ? null : id)}
              />
            </div>
          </div>
        )}
        <div className="st-row">
          <span className="st-field">
            <span className="st-name">Saved crews</span>
            <small className="st-hint">
              Crews you build. They show with the presets wherever a crew is picked.
            </small>
          </span>
          <div className="st-controls st-saved-crews">
            {!loaded && load.state === 'failed' ? (
              <div className="st-crews-failed" role="alert">
                <p className="st-note">Saved crews could not be read. {load.message}</p>
                <button
                  type="button"
                  className="button secondary"
                  onClick={() => void reloadCrews().catch(() => {})}
                >
                  <RotateCw size={13} aria-hidden="true" />
                  Try again
                </button>
              </div>
            ) : !loaded ? (
              <p className="st-hint">
                {load.state === 'loading'
                  ? 'Loading saved crews.'
                  : 'Saved crews load when the controller connects.'}
              </p>
            ) : saved.length === 0 ? (
              <p className="st-hint">None yet.</p>
            ) : (
              <ul className="st-saved-list">
                {saved.map((crew) => (
                  <li key={crew.id}>
                    <span className="st-field">
                      <span className="st-name">
                        {crew.name}
                        {defaultId === `saved:${crew.id}` && (
                          <span className="st-pill is-on">Default</span>
                        )}
                      </span>
                      <small className="st-hint">
                        {choices.find((choice) => choice.id === `saved:${crew.id}`)?.hint}
                      </small>
                    </span>
                    <button
                      type="button"
                      className="button secondary"
                      aria-label={`Edit ${crew.name}`}
                      onClick={() => setEditing(crew)}
                    >
                      <Pencil size={13} aria-hidden="true" />
                      Edit
                    </button>
                    <button
                      type="button"
                      className="button secondary"
                      aria-label={`Delete ${crew.name}`}
                      onClick={() => void remove(crew)}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                      Delete
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <button
              type="button"
              className="button secondary"
              disabled={!loaded || saved.length >= SAVED_CREWS_MAX}
              onClick={() => setEditing('new')}
            >
              <Plus size={14} aria-hidden="true" />
              New crew
            </button>
          </div>
        </div>
        {presets.map((preset) => (
          <div key={preset.name} className="st-row">
            <span className="st-field">
              <span className="st-name">Crew preset: {preset.name}</span>
              <small className="st-hint">{crewPresetHints[preset.name]}</small>
            </span>
            {preset.tiered ? (
              <TieredSteps preset={preset} catalog={catalog} />
            ) : (
              <div className="st-controls st-crew">
                {preset.members.map((member) => (
                  <div key={member.role} className="st-crew-role">
                    <span className="role-name">
                      <label htmlFor={`settings-${presetId(preset.name)}-${member.role}`}>
                        {crewRoleNames[member.role]}
                      </label>
                      <RoleInfo of={member.role} />
                    </span>
                    <span className="st-crew-pick">
                      <SelectionFields
                        id={`settings-${presetId(preset.name)}-${member.role}`}
                        effortLabel={`${preset.name} ${crewRoleNames[member.role]} effort`}
                        choices={choicesOfModels}
                        value={member.selection}
                        autoText={autoLabel(member.role)}
                        onChange={(selection) => pin(preset, member.role, { selection })}
                      />
                      <SubagentSwitch
                        id={`settings-${presetId(preset.name)}-${member.role}-subagents`}
                        role={`${preset.name} ${crewRoleNames[member.role]}`}
                        family={member.selection?.family ?? null}
                        checked={allowsSubagents(member, member.selection?.family)}
                        onChange={(allowSubagents) => pin(preset, member.role, { allowSubagents })}
                      />
                    </span>
                    {member.role === 'builder' && (
                      <NamedBuilders
                        id={`settings-${presetId(preset.name)}-builders`}
                        crew={preset}
                        choices={choicesOfModels}
                        newSelection={null}
                        autoText={namedAuto}
                        addClass="button secondary"
                        scope={preset.name}
                        onChange={(edit) => put(edit(preset))}
                      />
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
        <div className="st-row">
          <span className="st-field">
            <span className="st-name">Other roles</span>
            <small className="st-hint">A thread runs these outside any crew.</small>
          </span>
          <div className="st-controls st-crew">
            <span className="role-name">
              Advisor <RoleInfo of="advisor" />
            </span>
            <span className="role-name">
              Ask <RoleInfo of="ask" />
            </span>
          </div>
        </div>
      </div>
      {editing && (
        <CrewDialog
          catalog={catalog}
          initial={editing === 'new' ? null : editing}
          saved={saved}
          onClose={() => setEditing(null)}
          onSave={(crew) =>
            void change(() => saveCrew(crew)).then((done) => done && setEditing(null))
          }
        />
      )}
    </section>
  );
}
