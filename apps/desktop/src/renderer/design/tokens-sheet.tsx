import {
  type ModeSelection,
  type ModifierName,
  type Token,
  type TokenGroup,
  TokenGroupSchema,
  type TokenSource,
  type TokenTier,
  tokenSetsByMode,
} from '@crewkite/contracts';
import { ChevronDown, Copy, Pencil, Plus, Search, SlidersHorizontal } from 'lucide-react';
import {
  type CSSProperties,
  Fragment,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { type ColorCheck, categoryLabel, cssValue, valueText } from './model.ts';
import {
  contextWord,
  filterEntries,
  type ModeRow,
  modeLabel,
  ramps,
  type SheetEntry,
  type TierFilter,
} from './sheet.ts';

const TIERS: readonly { id: TokenTier; label: string }[] = [
  { id: 'primitive', label: 'Primitive' },
  { id: 'semantic', label: 'Semantic' },
  { id: 'component', label: 'Component' },
];
const TIER_FILTERS: readonly { id: TierFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  ...TIERS,
];
const plural = (count: number, one: string, many = `${one}s`) =>
  `${count.toLocaleString()} ${count === 1 ? one : many}`;
const capital = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
const usesText = (uses: number | null) => (uses === null ? '' : plural(uses, 'use'));
// Specimens draw with the system's own values through custom properties the stylesheet reads.
const vars = (values: Record<string, string | null>) =>
  Object.fromEntries(Object.entries(values).filter(([, value]) => value !== null)) as CSSProperties;

/** The arrow between two paths. A screen reader hears it as "refers to". */
const Arrow = () => (
  <>
    <span aria-hidden="true"> → </span>
    <span className="ds-sr"> refers to </span>
  </>
);
const Chain = ({ paths }: { paths: readonly string[] }) => (
  <>
    {paths.map((path, index) => (
      <Fragment key={path}>
        {index > 0 && <Arrow />}
        {path}
      </Fragment>
    ))}
  </>
);

/**
 * A pick-one set drawn as joined segments. Native radios give it the arrow keys and one tab stop,
 * and a pick only redraws.
 */
export function Radios<T extends string>({
  name,
  options,
  value,
  marked,
  onPick,
}: {
  name: string;
  options: readonly { id: T; label: ReactNode }[];
  value: T;
  /** Options drawn with a ring, such as a mode other than the default. */
  marked?: (id: T) => boolean;
  onPick: (id: T) => void;
}) {
  return (
    <span className="dp-segments">
      {options.map((option) => (
        <label key={option.id} className={marked?.(option.id) ? 'is-picked' : undefined}>
          <input
            className="ds-sr"
            type="radio"
            name={name}
            value={option.id}
            checked={value === option.id}
            onChange={() => onPick(option.id)}
          />
          {option.label}
        </label>
      ))}
    </span>
  );
}

/** A small drawing of one value: a chip, a bar, a corner, a shadow or a line of type. */
function Specimen({ entry, isColor }: { entry: SheetEntry; isColor: ColorCheck }) {
  const type = entry.value.$type;
  const css = cssValue(type, entry.text, isColor);
  if (type === 'color')
    return (
      <span
        className={css ? 'ds-chip is-small dp-chip' : 'ds-chip is-small dp-chip is-unknown'}
        style={vars({ '--ds-swatch': css })}
        aria-hidden="true"
      />
    );
  if (entry.group === 'spacing')
    return <span className="dp-bar" style={vars({ '--dp-size': css })} aria-hidden="true" />;
  if (entry.group === 'radius')
    return <span className="dp-corner" style={vars({ '--dp-radius': css })} aria-hidden="true" />;
  if (type === 'shadow')
    return <span className="dp-shadow" style={vars({ '--dp-shadow': css })} aria-hidden="true" />;
  if (type === 'fontFamily' || type === 'fontWeight')
    return (
      <span
        className="dp-type"
        style={vars({
          '--dp-family': type === 'fontFamily' ? css : null,
          '--dp-weight': type === 'fontWeight' ? css : null,
        })}
        aria-hidden="true"
      >
        Aa
      </span>
    );
  return <span className="dp-blank" aria-hidden="true" />;
}

/**
 * The design system as one sheet of specimens: every group, the tiers top to bottom inside each,
 * drawn for the modes the switch picks. A token opens its detail on a click. Nothing here edits;
 * Edit token and Add token hand over to the editor with the same model.
 */
export function TokensSheet({
  source,
  entries,
  rows,
  selection,
  onSelection,
  usesNote,
  note,
  tier,
  onTier,
  text,
  onText,
  isColor,
  filterRef,
  onEdit,
  onAdd,
  onEditAll,
}: {
  /** What the entries were drawn from, for the detail's values in each mode. */
  source: TokenSource;
  entries: readonly SheetEntry[];
  rows: readonly ModeRow[];
  selection: ModeSelection;
  onSelection: (next: ModeSelection) => void;
  /** Why uses are not counted yet, or null once a scan of the saved version has counted reads. */
  usesNote: string | null;
  note: string | null;
  tier: TierFilter;
  onTier: (next: TierFilter) => void;
  text: string;
  onText: (next: string) => void;
  isColor: ColorCheck;
  filterRef: RefObject<HTMLInputElement | null>;
  onEdit: (path: string) => void;
  onAdd: (group: TokenGroup) => void;
  onEditAll: () => void;
}) {
  const ids = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const [open, setOpen] = useState<string | null>(null);
  const detail = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  // The token the detail was last shown for. A light dismiss closes the detail only if no other
  // token was clicked since, so a click on a second token moves the detail to it.
  const shownFor = useRef<string | null>(null);
  const shown = useMemo(() => filterEntries(entries, tier, text), [entries, tier, text]);
  const moved = entries.filter((entry) => entry.moved).length;
  const picked = rows.some((row) => selection[row.name] !== undefined);
  const selected = shown.find((entry) => entry.path === open) ?? null;

  useEffect(() => {
    const element = detail.current;
    if (!element) return;
    shownFor.current = selected?.path ?? null;
    if (selected && !element.matches(':popover-open')) element.showPopover();
    if (!selected && element.matches(':popover-open')) element.hidePopover();
  }, [selected]);

  const token = (entry: SheetEntry, children: ReactNode, className: string) => (
    <button
      key={entry.path}
      type="button"
      className={`${className}${entry.uses === 0 ? ' is-unused' : ''}${open === entry.path ? ' is-open' : ''}`}
      data-token={entry.path}
      aria-haspopup="dialog"
      aria-expanded={open === entry.path}
      style={open === entry.path ? { anchorName: `--dp-token-${ids}` } : undefined}
      onClick={(event) => {
        opener.current = event.currentTarget;
        setOpen(entry.path);
      }}
    >
      {children}
    </button>
  );
  const uses = (entry: SheetEntry) =>
    entry.uses === 0 ? (
      <span className="dp-unused">Unused</span>
    ) : (
      <span className="dp-uses">{entry.uses ?? ''}</span>
    );
  const movedDot = (entry: SheetEntry) =>
    entry.moved ? <span className="dp-moved" role="img" aria-label="moved in this view" /> : null;

  const tierBlock = (group: TokenGroup, id: TokenTier, list: SheetEntry[]) => {
    const unused = list.filter((entry) => entry.uses === 0).length;
    const label = TIERS.find((item) => item.id === id)?.label;
    return (
      <section key={id} className="dp-tier" aria-label={`${categoryLabel(group)}, ${label}`}>
        <div className="dp-tier-head">
          <span className={`dp-tier-mark is-${id}`} aria-hidden="true" />
          <span>{label}</span>
          <span className="dp-count">{list.length}</span>
          {unused > 0 && <span className="dp-unused">{unused} unused</span>}
          <span className="dp-tier-uses">{usesNote ? '' : 'Uses'}</span>
        </div>
        {group === 'color' && id === 'primitive' ? (
          <div className="dp-ramps">
            {ramps(list).map((ramp) => (
              <div key={ramp.name || '-'} className="dp-ramp">
                {ramp.name && <span className="dp-ramp-name">{ramp.name}</span>}
                <div className="dp-steps">
                  {ramp.steps.map((entry) =>
                    token(
                      entry,
                      <>
                        <span
                          className="dp-step-chip"
                          style={vars({ '--ds-swatch': cssValue('color', entry.text, isColor) })}
                        />
                        <span className="dp-step-name">
                          {movedDot(entry)}
                          <span className="ds-sr">{`${entry.path}, ${entry.text}`}</span>
                          <span aria-hidden="true">
                            {ramp.name ? entry.name.slice(ramp.name.length + 1) : entry.name}
                          </span>
                        </span>
                        <span className="dp-step-uses">
                          {entry.uses === 0 ? 'unused' : usesText(entry.uses)}
                        </span>
                      </>,
                      'dp-step',
                    ),
                  )}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className={id === 'component' ? 'dp-rows is-wide' : 'dp-rows'}>
            {list.map((entry) =>
              token(
                entry,
                <>
                  <Specimen entry={entry} isColor={isColor} />
                  <span className="dp-path">
                    {id === 'component' ? (
                      <Chain paths={[entry.path, ...entry.chain]} />
                    ) : (
                      entry.path
                    )}
                  </span>
                  <span className="dp-ref">
                    {movedDot(entry)}
                    {id === 'semantic' ? (
                      <>
                        <Arrow />
                        {entry.chain[0]}
                      </>
                    ) : (
                      entry.text
                    )}
                  </span>
                  {uses(entry)}
                </>,
                'dp-token',
              ),
            )}
          </div>
        )}
      </section>
    );
  };

  const groupCard = (group: TokenGroup) => {
    const all = entries.filter((entry) => entry.group === group);
    const list = shown.filter((entry) => entry.group === group);
    return (
      <section key={group} className="dp-group" aria-labelledby={`${ids}-${group}`}>
        <div className="dp-group-head">
          <h3 id={`${ids}-${group}`}>
            {categoryLabel(group)} <span className="dp-count">{all.length}</span>
          </h3>
          <button type="button" className="dp-link" onClick={() => onAdd(group)}>
            <Plus size={12} aria-hidden="true" />
            Add token
          </button>
        </div>
        {list.length === 0 ? (
          <p className="ds-hint">{all.length === 0 ? 'No tokens yet.' : 'No tokens match.'}</p>
        ) : (
          TIERS.map(({ id }) => {
            const inTier = list.filter((entry) => entry.tier === id);
            return inTier.length > 0 ? tierBlock(group, id, inTier) : null;
          })
        )}
      </section>
    );
  };

  const [color, ...others] = TokenGroupSchema.options;
  return (
    <div className="dp-sheet">
      <div className="dp-toolbar">
        <fieldset className="dp-radio-set">
          <legend className="ds-sr">Tier</legend>
          <Radios
            name={`${ids}-tier`}
            value={tier}
            onPick={onTier}
            options={TIER_FILTERS.map((item) => ({
              id: item.id,
              label: (
                <>
                  {item.id !== 'all' && (
                    <span className={`dp-tier-mark is-${item.id}`} aria-hidden="true" />
                  )}
                  {item.label}
                  <span className="dp-count">
                    {item.id === 'all'
                      ? entries.length
                      : entries.filter((entry) => entry.tier === item.id).length}
                  </span>
                </>
              ),
            }))}
          />
        </fieldset>
        <div className="ds-filter dp-sheet-filter">
          <Search size={13} aria-hidden="true" />
          <input
            ref={filterRef}
            type="search"
            aria-label="Filter by name, value or variable"
            aria-keyshortcuts="Meta+F Control+F"
            placeholder="Filter by name, value or variable"
            value={text}
            onChange={(event) => onText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && text) {
                event.preventDefault();
                onText('');
              }
            }}
          />
        </div>
        <button type="button" className="button secondary" onClick={onEditAll}>
          <Pencil size={13} aria-hidden="true" />
          Edit tokens
        </button>
        {rows.length > 0 && (
          <ModeSwitch
            rows={rows}
            selection={selection}
            onSelection={onSelection}
            redraws="The specimens redraw."
          />
        )}
      </div>
      {note && <p className="ds-note">{note}</p>}
      {picked && (
        <div className="dp-mode-banner" role="status">
          <SlidersHorizontal size={13} aria-hidden="true" />
          <span>
            Showing{' '}
            {rows
              .flatMap((row) => {
                const context = selection[row.name];
                return context ? [contextWord(row.name, context)] : [];
              })
              .join(', ')}
            .{' '}
            {moved === 0
              ? 'No token differs from the default view.'
              : `${plural(moved, 'token')} ${moved === 1 ? 'differs' : 'differ'} from the default view, marked with a dot.`}
          </span>
          <button type="button" className="dp-link" onClick={() => onSelection({})}>
            Reset
          </button>
        </div>
      )}
      {usesNote && <p className="ds-hint">{usesNote}</p>}
      <div className="dp-groups">
        <div className="dp-column">{color && groupCard(color)}</div>
        <div className="dp-column">{others.map(groupCard)}</div>
      </div>
      <div
        ref={detail}
        popover="auto"
        role="dialog"
        aria-labelledby={`${ids}-detail`}
        className="dp-popover dp-detail"
        style={{ positionAnchor: `--dp-token-${ids}` } as CSSProperties}
        onToggle={(event) => {
          const state = (event.nativeEvent as ToggleEvent).newState;
          if (state === 'open') detail.current?.querySelector<HTMLElement>('button')?.focus();
          else {
            setOpen((now) => (now === shownFor.current ? null : now));
            const active = document.activeElement;
            if (!active || active === document.body || detail.current?.contains(active))
              opener.current?.focus();
          }
        }}
      >
        {selected && (
          <TokenDetail
            entry={selected}
            source={source}
            headingId={`${ids}-detail`}
            onEdit={() => {
              detail.current?.hidePopover();
              onEdit(selected.path);
            }}
          />
        )}
      </div>
    </div>
  );
}

/** The mode switch: one row per modifier, in the order they apply. Nothing it picks is saved. */
export function ModeSwitch({
  rows,
  selection,
  onSelection,
  redraws,
}: {
  rows: readonly ModeRow[];
  selection: ModeSelection;
  onSelection: (next: ModeSelection) => void;
  /** What redraws when a mode is picked, as the tab names it. */
  redraws: string;
}) {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const picked = rows.some((row) => selection[row.name] !== undefined);
  return (
    <>
      <button
        type="button"
        className={picked ? 'dp-switch is-picked' : 'dp-switch'}
        aria-haspopup="dialog"
        popoverTarget={`dp-modes-${id}`}
        style={{ anchorName: `--dp-modes-${id}` }}
      >
        <SlidersHorizontal size={13} aria-hidden="true" />
        <span className="ds-sr">View as </span>
        <span className="dp-switch-label">{modeLabel(rows, selection)}</span>
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      <div
        id={`dp-modes-${id}`}
        popover="auto"
        role="dialog"
        aria-labelledby={`dp-modes-title-${id}`}
        className="dp-popover dp-modes"
        style={{ positionAnchor: `--dp-modes-${id}` } as CSSProperties}
      >
        <div className="dp-modes-head">
          <strong id={`dp-modes-title-${id}`}>View as</strong>
          <span>{redraws} Nothing is saved.</span>
          <button
            type="button"
            className="dp-link"
            disabled={!picked}
            onClick={() => onSelection({})}
          >
            Reset
          </button>
        </div>
        {rows.map((row) => {
          const current = selection[row.name] ?? row.default;
          return (
            <fieldset key={row.name} className="dp-mode-row">
              <legend>{capital(row.name)}</legend>
              <Radios
                name={`dp-modes-${id}-${row.name}`}
                value={current}
                marked={(context) => context === current && context !== row.default}
                onPick={(context) => {
                  const { [row.name]: _, ...rest } = selection;
                  onSelection(context === row.default ? rest : { ...rest, [row.name]: context });
                }}
                options={row.contexts.map((context) => ({
                  id: context,
                  label: capital(contextWord(row.name, context)),
                }))}
              />
              <span className="dp-count">{plural(row.sets, 'token')}</span>
            </fieldset>
          );
        })}
      </div>
    </>
  );
}

/** What a click on a token opens: its chain, its value in each mode, its uses and its variable. */
function TokenDetail({
  entry,
  source,
  headingId,
  onEdit,
}: {
  entry: SheetEntry;
  source: TokenSource;
  headingId: string;
  onEdit: () => void;
}) {
  const [copied, setCopied] = useState<string | null>(null);
  const css = `var(${entry.variable})`;
  // The value in the default modes, then in each context that gives this token another value.
  const modes = useMemo(() => {
    let sets: ReturnType<typeof tokenSetsByMode> = [];
    try {
      sets = source.modifiers ? tokenSetsByMode(source) : [];
    } catch {
      // A combination that does not resolve has no value to list. The editor names the problem.
    }
    const values = sets.map(({ selection, tokens }) => {
      const [name, context] = (Object.entries(selection)[0] ?? []) as [ModifierName?, string?];
      const value = (tokens[entry.group] as Record<string, Token>)[entry.name];
      return {
        label: name && context ? capital(contextWord(name, context)) : 'Default modes',
        text: value ? valueText(value) : '',
      };
    });
    return values.filter((value, index) => index === 0 || value.text !== values[0]?.text);
  }, [source, entry]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(css);
      setCopied('Copied.');
    } catch {
      // The clipboard can be blocked. The variable stays selectable.
      setCopied('The clipboard is blocked. Select the variable to copy it.');
    }
  }
  const reads =
    entry.reads === null
      ? 'Not counted until the project scan reads this version.'
      : `${plural(entry.reads, 'var() read')} in the project's committed style files.`;
  const sources = entry.sources;
  return (
    <div className="dp-detail-body">
      <div className="dp-detail-head">
        <h3 id={headingId} className="dp-path">
          {entry.path}
        </h3>
        <button type="button" className="button secondary" onClick={() => void copy()}>
          <Copy size={12} aria-hidden="true" />
          <span className="ds-sr">Copy CSS variable </span>
          <code className="dp-variable">{css}</code>
        </button>
      </div>
      <p className="dp-copied" role="status">
        {copied}
      </p>
      <dl className="dp-facts">
        <dt>Tier</dt>
        <dd>{capital(entry.tier)}</dd>
        <dt>Chain</dt>
        <dd className="dp-path">
          <Chain paths={[entry.path, ...entry.chain]} />
        </dd>
        <dt>Value</dt>
        <dd className="dp-path">{entry.text}</dd>
        {modes.length > 1 && (
          <>
            <dt>Modes</dt>
            <dd>
              <ul className="dp-mode-values">
                {modes.map((mode) => (
                  <li key={mode.label}>
                    <span>{mode.label}</span>
                    <span className="dp-path">{mode.text}</span>
                  </li>
                ))}
              </ul>
            </dd>
          </>
        )}
        <dt>Uses</dt>
        <dd>
          {reads}{' '}
          {entry.referrers.length === 0
            ? 'No token refers to it.'
            : `Referred to by ${entry.referrers.join(', ')}.`}
          {sources && (
            <>
              {sources.places.length > 0 && (
                <ul className="dp-mode-values dp-usage-files">
                  {sources.places.map(({ file, reads }) => (
                    <li key={file}>
                      <code className="dp-usage-path">{file}</code>
                      <span>{plural(reads, 'read')}</span>
                    </li>
                  ))}
                </ul>
              )}
              {sources.files > sources.places.length && (
                <span>
                  {plural(
                    sources.files - sources.places.length,
                    sources.places.length ? 'more file' : 'file',
                  )}
                  .
                </span>
              )}
            </>
          )}
        </dd>
      </dl>
      <button type="button" className="button secondary" onClick={onEdit}>
        <Pencil size={13} aria-hidden="true" />
        Edit token
      </button>
    </div>
  );
}
