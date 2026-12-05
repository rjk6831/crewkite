import {
  type ModeSelection,
  resolveTokens,
  type Token,
  type TokenGroup,
  type TokenSet,
  type TokenSource,
} from '@crewkite/contracts';
import { Info } from 'lucide-react';
import { type CSSProperties, type ReactNode, useId, useState } from 'react';
import { resolveColor } from './editors.tsx';
import { type ColorCheck, contrastLabel, contrastRatio, cssValue, valueText } from './model.ts';
import { modeRows, pickedModes } from './sheet.ts';
import { ModeSwitch, Radios } from './tokens-sheet.tsx';

/** A part of the sample sheet, the token names that usually play it, and what it is called. */
type Role = {
  id: string;
  group: TokenGroup;
  type?: Token['$type'];
  patterns: RegExp[];
  label: string;
};
// Names are matched against the path below the group, exact names first, so a component token such
// as `button.background` is never taken for the page.
const ROLES: readonly Role[] = [
  {
    id: 'page',
    group: 'color',
    patterns: [/^(background|bg|page|canvas)$/, /^(background|bg)\.(default|base|page)$/],
    label: 'page background',
  },
  {
    id: 'surface',
    group: 'color',
    patterns: [/^card\.background$/, /^(surface|card|panel)$/, /^surface\.(default|base)$/],
    label: 'card background',
  },
  {
    id: 'text',
    group: 'color',
    patterns: [/^(text|ink|foreground|fg)$/, /^(text|foreground)\.(default|primary|base)$/],
    label: 'text',
  },
  {
    id: 'muted',
    group: 'color',
    patterns: [
      /^(text|foreground)-(muted|secondary|dim)$/,
      /^(text|foreground)\.(muted|secondary)$/,
    ],
    label: 'muted text',
  },
  {
    id: 'border',
    group: 'color',
    patterns: [/^input\.border$/, /^(border|line|divider)$/, /^border\.(default|base)$/],
    label: 'border',
  },
  {
    id: 'focus',
    group: 'color',
    patterns: [/^input\.border-focus$/, /^(focus|ring|focus-ring)$/],
    label: 'focus ring',
  },
  {
    id: 'action',
    group: 'color',
    patterns: [/^button\.background$/, /^(action|accent|primary|brand)$/],
    label: 'main button',
  },
  {
    id: 'onAction',
    group: 'color',
    patterns: [/^button\.text$/, /^(on-action|accent-ink|on-accent|on-primary)$/],
    label: 'text on the main button',
  },
  { id: 'link', group: 'color', patterns: [/^link$/, /^(action|accent|primary)$/], label: 'link' },
  {
    id: 'danger',
    group: 'color',
    patterns: [/^alert\.text$/, /^(danger|error)$/],
    label: 'alert text',
  },
  {
    id: 'dangerSoft',
    group: 'color',
    patterns: [/^alert\.background$/, /^(danger|error)-(soft|bg|background)$/],
    label: 'alert background',
  },
  {
    id: 'font',
    group: 'type',
    type: 'fontFamily',
    patterns: [/^(sans|ui|body|base)$/, /^font\.(sans|ui|body|base)$/, /./],
    label: 'font',
  },
  {
    id: 'control',
    group: 'radius',
    patterns: [/^button$/, /^control$/, /^(sm|md|r\.2)$/, /./],
    label: 'control corners',
  },
  {
    id: 'corner',
    group: 'radius',
    patterns: [/^card$/, /^(lg|md|r\.4)$/, /./],
    label: 'card corners',
  },
  {
    id: 'inset',
    group: 'spacing',
    patterns: [/^button\.padding$/, /^inset$/, /^(3|space\.3|md)$/],
    label: 'spacing',
  },
  {
    id: 'shadow',
    group: 'shadow',
    patterns: [/^card$/, /^(raised|sm|1)$/, /./],
    label: 'card shadow',
  },
];

/** The CSS each part draws with, by role, from one resolved set. A role the system lacks is null. */
function sampleValues(set: TokenSet, isColor: ColorCheck): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const role of ROLES) {
    const tokens = Object.entries(set[role.group] as Record<string, Token>).filter(
      ([, token]) => !role.type || token.$type === role.type,
    );
    let css: string | null = null;
    for (const pattern of role.patterns) {
      const found = tokens.find(([name]) => pattern.test(name));
      if (found) {
        css = cssValue(found[1].$type, valueText(found[1]), isColor);
        break;
      }
    }
    out[role.id] = css;
  }
  return out;
}

/** The parts a system has no token for. The sample draws them in plain grey. */
function missingLine(values: Record<string, string | null>): string | null {
  const missing = ROLES.filter((role) => !values[role.id]).map((role) => role.label);
  if (missing.length === 0) return null;
  const list =
    missing.length === 1 ? missing[0] : `${missing.slice(0, -1).join(', ')} or ${missing.at(-1)}`;
  return `No token for the ${list}. The sample draws ${missing.length === 1 ? 'it' : 'them'} plain.`;
}

const style = (values: Record<string, string | null>) =>
  Object.fromEntries(
    Object.entries(values).flatMap(([id, css]) => (css ? [[`--pv-${id}`, css]] : [])),
  ) as CSSProperties;

/**
 * The built-in parts drawn with one version's values. Nothing in it is a live control, so it reads
 * as one picture with a label.
 */
function Sample({ values, label }: { values: Record<string, string | null>; label: string }) {
  return (
    <div className="pv-sample" style={style(values)} role="img" aria-label={label}>
      <p className="pv-title">Order summary</p>
      <p className="pv-text">
        Your cart holds 3 items. <span className="pv-link">Edit cart</span>
      </p>
      <p className="pv-muted">Prices include tax. Shipping is free over $50.</p>
      <div className="pv-buttons">
        <span className="pv-button is-main">Check out</span>
        <span className="pv-button">Keep shopping</span>
      </div>
      <span className="pv-label">Promo code</span>
      <span className="pv-input">SPRING25</span>
      <div className="pv-card">
        <strong>Free returns</strong>
        <span className="pv-muted">Send it back within 30 days.</span>
      </div>
      <p className="pv-alert">Card declined. Try another card.</p>
    </div>
  );
}

/** The main button's contrast in words, from the values the sample drew. */
function buttonContrast(values: Record<string, string | null>, isColor: ColorCheck): string {
  const fill = values.action;
  const ink = values.onAction;
  if (!fill || !ink) return 'Check out: no action color and text on it to check.';
  const top = resolveColor(ink, isColor);
  const bottom = resolveColor(fill, isColor);
  if (!top || !bottom) return `Check out: ${ink} on ${fill}.`;
  return `Check out: ${ink} on ${fill}, ${contrastLabel(contrastRatio(top, bottom))}.`;
}

function resolved(source: TokenSource | null, selection: ModeSelection) {
  if (!source) return null;
  try {
    return resolveTokens(source, pickedModes(modeRows(source), selection));
  } catch {
    return null;
  }
}

/**
 * The sample sheet: a button, an input, a card, text and an alert, drawn with the saved version
 * and beside it with the unsaved draft, in the modes the switch picks.
 */
export function PreviewTab({
  saved,
  draft,
  version,
  unsaved,
  projectViews,
  selection,
  onSelection,
  isColor,
}: {
  /** The saved version, or null before version 1. */
  saved: TokenSource | null;
  draft: TokenSource;
  version: number;
  unsaved: boolean;
  projectViews: ReactNode;
  selection: ModeSelection;
  onSelection: (next: ModeSelection) => void;
  isColor: ColorCheck;
}) {
  const heading = useId();
  const [layout, setLayout] = useState<'both' | 'draft'>('both');
  const rows = modeRows(draft);
  const savedSet = resolved(saved, selection);
  const draftSet = unsaved || !saved ? resolved(draft, selection) : null;
  const savedValues = savedSet ? sampleValues(savedSet, isColor) : null;
  const draftValues = draftSet ? sampleValues(draftSet, isColor) : null;
  const changed =
    savedValues && draftValues
      ? [
          ...new Set(
            ROLES.filter((role) => savedValues[role.id] !== draftValues[role.id]).map(
              (role) => role.label,
            ),
          ),
        ]
      : [];
  const broken = (unsaved || !saved) && !draftSet;

  return (
    <div className="pv-tab">
      <div className="dp-toolbar">
        {savedValues && draftValues && (
          <fieldset className="dp-radio-set">
            <legend className="ds-sr">Sample sheet comparison</legend>
            <Radios
              name={heading}
              value={layout}
              onPick={setLayout}
              options={[
                { id: 'both', label: 'Saved and draft' },
                { id: 'draft', label: 'Draft only' },
              ]}
            />
          </fieldset>
        )}
        <p className="ds-hint">Project screenshots show what the preview server is serving.</p>
        {rows.length > 0 && (
          <ModeSwitch
            rows={rows}
            selection={pickedModes(rows, selection)}
            onSelection={onSelection}
            redraws="The sample redraws."
          />
        )}
      </div>
      {broken && (
        <p className="ds-note">
          The draft has a value to fix first.
          {saved ? ` The sample shows version ${version}.` : ''}
        </p>
      )}
      <div className="pv-layout">
        <section className="pv-samples" aria-labelledby={heading}>
          <h3 id={heading}>Sample sheet</h3>
          <div className="pv-columns">
            {savedValues && (!draftValues || layout === 'both') && (
              <div className="pv-column">
                <p className="pv-head">
                  <strong>Saved</strong> version {version}
                </p>
                <Sample values={savedValues} label={`Sample sheet, version ${version}`} />
                <p className="pv-foot">{buttonContrast(savedValues, isColor)}</p>
                {missingLine(savedValues) && <p className="pv-foot">{missingLine(savedValues)}</p>}
              </div>
            )}
            {draftValues && (
              <div className="pv-column">
                <p className="pv-head">
                  <strong>Draft</strong> not saved
                </p>
                <Sample values={draftValues} label="Sample sheet, unsaved draft" />
                <p className="pv-foot">{buttonContrast(draftValues, isColor)}</p>
                {missingLine(draftValues) && <p className="pv-foot">{missingLine(draftValues)}</p>}
                {savedValues && (
                  <p className="pv-foot">
                    <Info size={12} aria-hidden="true" />
                    {changed.length > 0
                      ? `Changed here: ${changed.join(', ')}.`
                      : 'The draft changes nothing these parts draw with.'}
                  </p>
                )}
              </div>
            )}
            {savedValues && !draftValues && !broken && (
              <p className="ds-hint pv-alone">
                Edit a token to compare a draft with the saved version.
              </p>
            )}
          </div>
        </section>
        {projectViews}
      </div>
    </div>
  );
}
