import {
  type ChatCatalogRead,
  type ChatEffort,
  type ChatFamily,
  type ChatHandoffMode,
  type ChatModelSelection,
  rankFamilies,
  tightestAllowance,
} from '@crewkite/contracts';
import { ArrowRightLeft, Check, ChevronDown, ChevronRight } from 'lucide-react';
import { type KeyboardEvent, useEffect, useId, useRef, useState } from 'react';
import { familyName } from '../components.tsx';
import { REOBSERVE_MS } from '../local-setup-flow.ts';
import { Select } from '../select.tsx';
import { familyModel } from '../settings/preferences.ts';
import { formatSpan } from '../usage-gauges.tsx';
import { currentAllowance } from '../usage-presentation.ts';
import { FamilyMark } from './family-mark.tsx';
import {
  effortLabel,
  effortLevels,
  MODEL_ID,
  modelGroups,
  offLine,
  shownEffort,
} from './model-groups.ts';

type Entry = ChatCatalogRead['families'][number];

export { effortLabel };

const loop =
  'M12 7C9 3.5 7.6 2.5 5.6 2.5a4.5 4.5 0 0 0 0 9C10 11.5 14 2.5 18.4 2.5a4.5 4.5 0 0 1 0 9C16.4 11.5 15 10.5 12 7Z';

export function effortMark(level: string, running = false) {
  if (level !== 'persistent') return null;
  return (
    <svg
      className={running ? 'persistent-mark is-running' : 'persistent-mark'}
      viewBox="0 0 24 14"
      width="17"
      height="11"
      fill="none"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={loop} opacity="0.72" />
      <path d={loop} pathLength="100" strokeDasharray="22 78" />
    </svg>
  );
}

/**
 * The efforts one model offers. Every place that edits a selection uses it, so labels match. A
 * saved effort the model no longer offers stays visible so the person can see it and change it.
 */
export function EffortSelect({
  efforts,
  value,
  label,
  onChange,
}: {
  efforts: readonly ChatEffort[];
  value: ChatEffort;
  label?: string;
  onChange: (effort: ChatEffort) => void;
}) {
  return (
    <Select
      className="effort-select"
      optionIcon={effortMark}
      aria-label={label}
      value={value}
      onChange={(event) => onChange(event.target.value as ChatEffort)}
    >
      {!efforts.includes(value) && (
        <option value={value}>{effortLabel(value)} (not available now)</option>
      )}
      {efforts.map((effort) => (
        <option key={effort} value={effort}>
          {effortLabel(effort)}
        </option>
      ))}
    </Select>
  );
}

const left = (percent: number | null) =>
  percent === null ? 'Allowance unknown' : `${Math.floor(percent)}% left`;

// The window with the least left decides what the person can still do, so it is the one shown. The
// family line follows its default model. A window named for another model does not count.
function allowance(listed: Entry, nowMs: number): string {
  if (listed.family === 'local' && listed.remaining.length === 0) return 'Runs on this computer';
  const entry = currentAllowance(listed, nowMs);
  const { percent, resetsAt } = tightestAllowance(entry, familyModel(entry));
  const reset = resetsAt ? Date.parse(resetsAt) - nowMs : null;
  return percent !== null && reset !== null && reset > 0
    ? `${left(percent)}, resets in ${formatSpan(reset)}`
    : left(percent);
}

// A model with a window of its own, such as a weekly pool for one model, shows what it has left
// on its row when that differs from the family line.
function modelAllowance(listed: Entry, model: string, nowMs: number): string | null {
  const entry = currentAllowance(listed, nowMs);
  const own = left(tightestAllowance(entry, model).percent);
  return own === left(tightestAllowance(entry, familyModel(entry)).percent) ? null : own;
}

export function findModel(catalog: ChatCatalogRead | null, selection: ChatModelSelection | null) {
  const entry = catalog?.families.find(({ family }) => family === selection?.family);
  return { entry, model: entry?.models.find(({ model }) => model === selection?.model) };
}

// The top family in the contract ranking, on its default model. A family with no models listed
// cannot be picked, so it does not compete. The thread's handoff mode orders the families the same
// way an automatic handoff would.
export function defaultSelection(
  catalog: ChatCatalogRead | null,
  exclude: readonly ChatFamily[] = [],
  mode: ChatHandoffMode = 'most-left',
): ChatModelSelection | null {
  const [entry] = rankFamilies(
    (catalog?.families ?? []).filter((value) => value.models.length > 0),
    exclude,
    (value) => familyModel(value),
    mode,
  );
  const chosen = entry && familyModel(entry);
  const model = entry?.models.find(({ model }) => model === chosen) ?? entry?.models[0];
  return entry && model
    ? { family: entry.family, model: model.model, effort: model.defaultEffort }
    : null;
}

// The picked model moves the thread when it belongs to another family. Otherwise the best ranked
// other family is offered, so the action works without a prior pick.
function handoffTarget(
  catalog: ChatCatalogRead | null,
  selection: ChatModelSelection | null,
  currentFamily: ChatFamily | null,
  mode: ChatHandoffMode,
): ChatModelSelection | null {
  if (!currentFamily) return null;
  if (selection && selection.family !== currentFamily) return selection;
  return defaultSelection(catalog, [currentFamily], mode);
}

export function ModelPicker({
  catalog,
  selection,
  currentFamily,
  running,
  nowMs,
  onOpen,
  onSelect,
  onHandoff,
  handoffMode = 'most-left',
  label: menuLabel = 'Provider and model',
  disabled = false,
  localSeen = null,
  onObserve,
}: {
  catalog: ChatCatalogRead | null;
  selection: ChatModelSelection | null;
  currentFamily: ChatFamily | null;
  running: boolean;
  nowMs: number;
  onOpen: () => void;
  onSelect: (selection: ChatModelSelection) => void;
  /** Without it the menu lists models only. The thread moves providers from the main composer. */
  onHandoff?: (selection: ChatModelSelection) => Promise<void>;
  /** The thread's mode, so the suggested provider is the one an automatic handoff would pick. */
  handoffMode?: ChatHandoffMode;
  label?: string;
  disabled?: boolean;
  /** `Last seen 2 h ago. Not connected.` for Local, when only a cached observation exists. */
  localSeen?: string | null;
  /** Reads the Local runtime again. Runs when the menu opens and every 15 seconds while it is open. */
  onObserve?: () => void;
}) {
  const [open, setOpen] = useState(false);
  // Families whose legacy models are shown. Every opening starts with them folded away.
  const [legacy, setLegacy] = useState<ReadonlySet<ChatFamily>>(new Set());
  // The family whose "Use a model ID" row is open for typing, and what has been typed.
  const [typing, setTyping] = useState<ChatFamily | null>(null);
  const [draft, setDraft] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  useEffect(() => {
    if (!open) return;
    const close = (event: Event) => {
      if (event instanceof KeyboardEvent) {
        if (event.key !== 'Escape' || event.isComposing) return;
        // Claimed here so the inspector, which listens after this, stays open for this press.
        event.preventDefault();
        setOpen(false);
        trigger.current?.focus();
      } else if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    // Focus that moves to something else, such as the search dialog, closes the menu too.
    const leave = (event: FocusEvent) => {
      if (event.relatedTarget instanceof Node && !root.current?.contains(event.relatedTarget))
        setOpen(false);
    };
    const element = root.current;
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', close, true);
    element?.addEventListener('focusout', leave);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', close, true);
      element?.removeEventListener('focusout', leave);
    };
  }, [open]);
  useEffect(() => {
    if (!open || !onObserve) return;
    onObserve();
    const timer = window.setInterval(onObserve, REOBSERVE_MS);
    return () => window.clearInterval(timer);
  }, [open, onObserve]);
  // Focus lands on the chosen model, so the arrow keys work as soon as the menu opens.
  useEffect(() => {
    if (!open) return;
    const items = menu.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)');
    (
      menu.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]:not(:disabled)') ??
      items?.[0]
    )?.focus();
  }, [open]);
  function onMenuKey(event: KeyboardEvent<HTMLDivElement>) {
    const items = [
      ...(menu.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []),
    ];
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    const to =
      event.key === 'ArrowDown'
        ? (at + 1) % items.length
        : event.key === 'ArrowUp'
          ? (at <= 0 ? items.length : at) - 1
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? items.length - 1
              : null;
    if (event.key === 'Tab') setOpen(false);
    if (to === null || items.length === 0) return;
    event.preventDefault();
    items[to].focus();
  }
  const { entry, model } = findModel(catalog, selection);
  const label = selection
    ? `${familyName(selection.family)} · ${model?.label ?? selection.model}`
    : 'Choose a model';
  const target = onHandoff ? handoffTarget(catalog, selection, currentFamily, handoffMode) : null;
  const targetName = target
    ? `${familyName(target.family)} · ${findModel(catalog, target).model?.label ?? target.model}`
    : null;
  const handoffTitle = running
    ? 'Wait for the current turn to finish.'
    : target
      ? `Move this thread to ${targetName} now.`
      : 'No other provider is connected.';
  return (
    <div className="th-picker" ref={root}>
      <button
        ref={trigger}
        type="button"
        className="th-pill"
        disabled={disabled}
        title={menuLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => {
          if (!open) {
            onOpen();
            setLegacy(new Set());
            setTyping(null);
          }
          setOpen(!open);
        }}
      >
        {selection && <span className={`th-dot family-${selection.family}`} aria-hidden="true" />}
        <span>{label}</span>
        <ChevronDown size={13} aria-hidden="true" />
      </button>
      {open && (
        <div
          className="th-menu"
          id={menuId}
          ref={menu}
          role="menu"
          aria-label={menuLabel}
          tabIndex={-1}
          onKeyDown={onMenuKey}
        >
          {!catalog && <p className="th-menu-empty">Models are not available yet.</p>}
          {catalog?.families.map((family) => {
            // Usage reads before Connect, so the family is listed and greyed.
            const offTitle = offLine(family, localSeen);
            const item = (model: Entry['models'][number]) => {
              const checked =
                selection?.family === family.family && selection.model === model.model;
              const own = family.connected ? modelAllowance(family, model.model, nowMs) : null;
              return (
                <button
                  key={model.model}
                  type="button"
                  role="menuitemradio"
                  aria-checked={checked}
                  disabled={!family.connected}
                  title={family.connected ? undefined : offTitle}
                  onClick={() => {
                    onSelect({
                      family: family.family,
                      model: model.model,
                      effort: checked && selection ? selection.effort : model.defaultEffort,
                    });
                    setOpen(false);
                  }}
                >
                  <span>{model.label}</span>
                  {model.hidden && <em>hidden</em>}
                  {own && <em>{own}</em>}
                  {checked && <Check size={14} aria-hidden="true" />}
                </button>
              );
            };
            const groups = modelGroups(family, selection);
            const older = groups.hidden;
            const shown = legacy.has(family.family);
            // Local models must be on this computer, so only the cloud clients take a typed ID.
            const typable = family.family !== 'local';
            const id = draft.trim();
            const validId = MODEL_ID.test(id);
            const selectId = () => {
              if (!validId) return;
              onSelect({ family: family.family, model: id, effort: 'default' });
              setOpen(false);
              trigger.current?.focus();
            };
            // A legacy model the thread already runs on stays in view with the group folded.
            const kept = older.filter(
              (model) => selection?.family === family.family && selection.model === model.model,
            );
            return (
              <div
                key={family.family}
                className="th-menu-group"
                title={family.connected ? undefined : offTitle}
              >
                <div className={family.connected ? 'th-menu-head' : 'th-menu-head is-off'}>
                  <FamilyMark family={family.family} />
                  <strong>{familyName(family.family)}</strong>
                  <span>{family.connected ? allowance(family, nowMs) : offTitle}</span>
                </div>
                {groups.live.map(item)}
                {older.length > 0 && (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      className="th-menu-legacy"
                      aria-expanded={shown}
                      disabled={!family.connected}
                      onClick={() => {
                        const next = new Set(legacy);
                        if (shown) next.delete(family.family);
                        else next.add(family.family);
                        setLegacy(next);
                      }}
                    >
                      <ChevronRight size={13} className="th-chevron" aria-hidden="true" />
                      <span>{shown ? 'Hidden' : 'Show hidden'}</span>
                      <em>{older.length}</em>
                    </button>
                    {(shown ? older : kept).map(item)}
                  </>
                )}
                {groups.used.length > 0 && (
                  <>
                    <p className="th-menu-sub">Used before on this account</p>
                    {groups.used.map(item)}
                  </>
                )}
                {groups.known.length > 0 && (
                  <>
                    <p className="th-menu-sub">Known models, not confirmed for this account</p>
                    {groups.known.map(item)}
                  </>
                )}
                {typable && (
                  <>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={groups.typed !== null}
                      aria-expanded={typing === family.family}
                      disabled={!family.connected}
                      onClick={() => {
                        setDraft(groups.typed ?? '');
                        setTyping(typing === family.family ? null : family.family);
                      }}
                    >
                      <span>Use a model ID</span>
                      {groups.typed && <em>{groups.typed}</em>}
                      {groups.typed && <Check size={14} aria-hidden="true" />}
                    </button>
                    {typing === family.family && family.connected && (
                      <div className="th-menu-id">
                        <input
                          aria-label={`${familyName(family.family)} model ID`}
                          value={draft}
                          maxLength={200}
                          spellCheck={false}
                          autoComplete="off"
                          // biome-ignore lint/a11y/noAutofocus: the row was opened to type here
                          autoFocus
                          onChange={(event) => setDraft(event.target.value)}
                          // The composer owns the form. Enter here must leave its draft alone.
                          onKeyDown={(event) => {
                            event.stopPropagation();
                            if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                            event.preventDefault();
                            selectId();
                          }}
                        />
                        <button type="button" disabled={!validId} onClick={selectId}>
                          Use
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>
            );
          })}
          {onHandoff && (
            <button
              type="button"
              role="menuitem"
              className="th-menu-foot"
              disabled={running || !target}
              title={handoffTitle}
              onClick={() => {
                if (!target) return;
                setOpen(false);
                void onHandoff(target);
              }}
            >
              <ArrowRightLeft size={14} aria-hidden="true" />
              <span>Continue on another provider</span>
              {target && !running && <em>{targetName}</em>}
            </button>
          )}
        </div>
      )}
      {entry && model && effortLevels(model.efforts).length > 0 && selection && (
        <span className="th-effort">
          <EffortSelect
            label="Effort"
            efforts={effortLevels(model.efforts)}
            value={shownEffort(selection.effort, model)}
            onChange={(effort) => onSelect({ ...selection, effort })}
          />
        </span>
      )}
    </div>
  );
}
