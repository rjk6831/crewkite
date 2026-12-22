import {
  type ChatCatalogRead,
  type GraphPolicy,
  MAX_LANE_FIXES,
  MAX_LANE_ROUNDS,
  MAX_PLAN_ASSIGN_RULES,
  type PlanAssignRule,
  type PlanRecipe,
} from '@crewkite/contracts';
import { ArrowDown, ArrowUp, Plus, X } from 'lucide-react';
import { useId, useLayoutEffect, useRef } from 'react';
import { Select } from '../select.tsx';
import { FamilyMark } from '../thread/family-mark.tsx';
import { effortLabel } from '../thread/model-groups.ts';
import { effortMark, findModel } from '../thread/model-picker.tsx';
import '../thread/subagents.css';
import {
  challengeWords,
  difficultyWords,
  dryRun,
  finalLabels,
  finalSteps,
  fixByWords,
  graphCosts,
  graphPolicy,
  newRule,
  ruleTargets,
  STAGES,
  type Stage,
  setChallenge,
  setFallback,
  setFinalEffort,
  setFix,
  setReviews,
  setRules,
  setStage,
  stageChoices,
  stageWords,
  targetWords,
  tickStage,
} from './graph-model.ts';
import type { ModelLabel, Problem } from './model.ts';

// The editable part of a recipe's Graph: reviews, fixes and the challenge, the assignment rules,
// the Local fallback and the checks of each stage. Each control shows the value the run takes,
// with the line that says what it costs, and writes into the draft through `change`. The form's
// fieldset turns every control off while the editor is read only. The dry run beside the steps
// shows what the draft does with a sample plan.

type Change = (edit: (draft: PlanRecipe) => void) => void;

const counts = (most: number) => Array.from({ length: most + 1 }, (_, count) => count);
const ANY = 'any';
/** A select's value for an optional field of a rule. */
const pick = (value: string | boolean | undefined) => (value === undefined ? ANY : String(value));
const flag = (value: string) => (value === ANY ? undefined : value === 'true');

function Problems({ id, lines }: { id: string; lines: readonly Problem[] }) {
  if (lines.length === 0) return null;
  return (
    <p id={id} className="rc-problem">
      {lines.map((problem) => problem.text).join(' ')}
    </p>
  );
}

export function GraphFields({
  catalog,
  draft,
  change,
  problems,
}: {
  catalog: ChatCatalogRead | null;
  draft: PlanRecipe;
  change: Change;
  problems: readonly Problem[];
}) {
  const ids = useId();
  const policy = graphPolicy(draft);
  const costs = graphCosts(draft);
  const targets = ruleTargets(draft);
  const rules = draft.graph?.assign ?? [];
  const lines = (field: string) => problems.filter((problem) => problem.field === field);
  const has = (field: string) => lines(field).length > 0;
  // A control is described by its cost line, then by its problem while it has one.
  const described = (field: string) =>
    [`${ids}-${field}-cost`, has(field) ? `${ids}-${field}-problem` : null]
      .filter(Boolean)
      .join(' ');
  // Moving or removing a rule takes its row away, so focus moves on once the next render is drawn.
  const focusNext = useRef<(() => HTMLElement | null | undefined) | null>(null);
  const addRule = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const next = focusNext.current;
    if (!next) return;
    focusNext.current = null;
    next()?.focus();
  });
  const byId = (id: string) => () => document.getElementById(id);
  const editRules = (edit: (list: PlanAssignRule[]) => void) =>
    change((next) => {
      const list = structuredClone(next.graph?.assign ?? []);
      edit(list);
      setRules(next, list);
    });
  const stageMode = (stage: Stage) => (policy.checks[stage] === null ? 'all' : 'some');

  return (
    <>
      <section className="rc-section" aria-labelledby={`${ids}-steps`}>
        <h4 id={`${ids}-steps`}>Review, fix and challenge</h4>
        <div className="rc-row">
          <label className="rc-label" htmlFor={`${ids}-reviews`}>
            Reviews per slice
          </label>
          <span className="rc-controls">
            <Select
              id={`${ids}-reviews`}
              value={policy.reviewRounds}
              aria-describedby={described('graph.review')}
              onChange={(event) => change((next) => setReviews(next, Number(event.target.value)))}
            >
              {counts(MAX_LANE_ROUNDS).map((count) => (
                <option key={count} value={count}>
                  {count === 0 ? 'None' : `Up to ${count}`}
                </option>
              ))}
            </Select>
          </span>
          <p id={`${ids}-graph.review-cost`} className="rc-note">
            {costs.review}
          </p>
          <Problems id={`${ids}-graph.review-problem`} lines={lines('graph.review')} />
        </div>
        <div className="rc-row">
          <span className="rc-label">Fixes</span>
          <span className="rc-controls">
            <Select
              aria-label="Who fixes"
              value={policy.fixBy}
              aria-describedby={described('graph.fix')}
              onChange={(event) =>
                change((next) =>
                  setFix(
                    next,
                    event.target.value === 'fixer' ? 'fixer' : 'builder',
                    graphPolicy(next).fixLimit,
                  ),
                )
              }
            >
              {(['fixer', 'builder'] as const).map((by) => (
                <option key={by} value={by}>
                  {fixByWords[by]}
                </option>
              ))}
            </Select>
            <Select
              aria-label="Most fixes per slice"
              value={policy.fixLimit}
              aria-describedby={described('graph.fix')}
              onChange={(event) =>
                change((next) => setFix(next, graphPolicy(next).fixBy, Number(event.target.value)))
              }
            >
              {counts(MAX_LANE_FIXES).map((count) => (
                <option key={count} value={count}>
                  {count === 0 ? 'None' : `Up to ${count}`}
                </option>
              ))}
            </Select>
          </span>
          <p id={`${ids}-graph.fix-cost`} className="rc-note">
            {costs.fix}
          </p>
          <Problems id={`${ids}-graph.fix-problem`} lines={lines('graph.fix')} />
        </div>
        <div className="rc-row">
          <label className="rc-label" htmlFor={`${ids}-challenge`}>
            Challenge
          </label>
          <span className="rc-controls">
            <Select
              id={`${ids}-challenge`}
              value={policy.challenge}
              aria-describedby={described('graph.challenge')}
              onChange={(event) =>
                change((next) => {
                  const when = (['end', 'each-slice', 'never'] as const).find(
                    (item) => item === event.target.value,
                  );
                  if (when) setChallenge(next, when);
                })
              }
            >
              {(Object.keys(challengeWords) as GraphPolicy['challenge'][]).map((when) => (
                <option key={when} value={when}>
                  {challengeWords[when]}
                </option>
              ))}
            </Select>
          </span>
          <p id={`${ids}-graph.challenge-cost`} className="rc-note">
            {costs.challenge}
          </p>
          <Problems id={`${ids}-graph.challenge-problem`} lines={lines('graph.challenge')} />
        </div>
        {finalSteps.map((step) => {
          if (step === 'review' && draft.shape === 'report') return null;
          if (step === 'challenge' && policy.challenge !== 'end') return null;
          const member =
            step === 'review'
              ? (policy.reviewer ?? policy.builders[0]?.selection)
              : policy.challenger;
          const saved = draft.graph?.final?.[step]?.effort;
          const levels = findModel(catalog, member ?? null).model?.efforts ?? [];
          const options = new Set(saved ? [...levels, saved] : levels);
          const id = `${ids}-final-${step}`;
          return (
            <div className="rc-row" key={step}>
              <label className="rc-label" htmlFor={id}>
                {finalLabels[step]} effort
              </label>
              <span className="rc-controls">
                <Select
                  id={id}
                  value={saved ?? ''}
                  optionIcon={effortMark}
                  onChange={({ target }) =>
                    change((next) => setFinalEffort(next, step, target.value || null))
                  }
                >
                  <option value="">Crew default</option>
                  {[...options].map((level) => (
                    <option key={level} value={level}>
                      {effortLabel(level)}
                    </option>
                  ))}
                </Select>
              </span>
            </div>
          );
        })}
      </section>

      <section className="rc-section" aria-labelledby={`${ids}-assign`}>
        <h4 id={`${ids}-assign`}>Who takes each slice</h4>
        <p className="rc-note">
          The first rule that matches a slice sends it on. A slice no rule matches goes to the
          builder. {costs.assign}
        </p>
        {rules.length > 0 && (
          <ol className="rc-rules">
            {rules.map((rule, index) => {
              const field = `graph.assign.${index}`;
              const name = `Rule ${index + 1}`;
              const row = `${ids}-rule-${index}`;
              const known = targets.some((target) => target.to === rule.to);
              const set = (edit: (item: PlanAssignRule) => void) =>
                editRules((list) => {
                  const item = list[index];
                  if (item) edit(item);
                });
              const when = (key: keyof PlanAssignRule['when'], value: unknown) =>
                set((item) => {
                  if (value === undefined) delete item.when[key];
                  else Object.assign(item.when, { [key]: value });
                });
              const move = (by: -1 | 1) => {
                editRules((list) => {
                  const [item] = list.splice(index, 1);
                  if (item) list.splice(index + by, 0, item);
                });
                // The same button on the rule's new row, or the other one where it reached an end.
                const to = index + by;
                const edge = to === 0 || to === rules.length - 1;
                focusNext.current = byId(
                  `${ids}-rule-${to}-${edge ? (by < 0 ? 'down' : 'up') : by < 0 ? 'up' : 'down'}`,
                );
              };
              return (
                // biome-ignore lint/suspicious/noArrayIndexKey: a rule has no identity but its place
                <li key={index}>
                  <fieldset
                    className="rc-row is-rule"
                    aria-labelledby={`${row}-name`}
                    aria-describedby={has(field) ? `${row}-problem` : undefined}
                  >
                    <span id={`${row}-name`} className="rc-label">
                      {name}
                    </span>
                    <span className="rc-controls">
                      <Select
                        id={`${row}-difficulty`}
                        aria-label={`${name} difficulty`}
                        value={rule.when.difficulty ?? ANY}
                        onChange={(event) => {
                          const value = (['easy', 'medium', 'hard'] as const).find(
                            (item) => item === event.target.value,
                          );
                          when('difficulty', value);
                        }}
                      >
                        <option value={ANY}>Any difficulty</option>
                        {(['easy', 'medium', 'hard'] as const).map((item) => (
                          <option key={item} value={item}>
                            {difficultyWords[item]}
                          </option>
                        ))}
                      </Select>
                      <Select
                        aria-label={`${name} reads or writes`}
                        value={pick(rule.when.readOnly)}
                        onChange={(event) => when('readOnly', flag(event.target.value))}
                      >
                        <option value={ANY}>Reads or writes</option>
                        <option value="true">Reads only</option>
                        <option value="false">Writes</option>
                      </Select>
                      <Select
                        aria-label={`${name} Local fit`}
                        value={pick(rule.when.fitsLocal)}
                        onChange={(event) => when('fitsLocal', flag(event.target.value))}
                      >
                        <option value={ANY}>Any size</option>
                        <option value="true">Fits Local</option>
                        <option value="false">Too big for Local</option>
                      </Select>
                      <Select
                        aria-label={`${name} sends to`}
                        value={rule.to}
                        onChange={(event) => {
                          const target = targets.find((item) => item.to === event.target.value);
                          if (target)
                            set((item) => {
                              item.to = target.to;
                            });
                        }}
                      >
                        {!known && (
                          <option value={rule.to}>{targetWords(rule.to)}, not in the crew</option>
                        )}
                        {targets.map((target) => (
                          <option key={target.to} value={target.to}>
                            {target.label}
                          </option>
                        ))}
                      </Select>
                      <button
                        id={`${row}-up`}
                        type="button"
                        className="icon-button"
                        aria-label={`Move ${name.toLowerCase()} up`}
                        data-tooltip="Move up"
                        disabled={index === 0}
                        onClick={() => move(-1)}
                      >
                        <ArrowUp size={14} aria-hidden="true" />
                      </button>
                      <button
                        id={`${row}-down`}
                        type="button"
                        className="icon-button"
                        aria-label={`Move ${name.toLowerCase()} down`}
                        data-tooltip="Move down"
                        disabled={index === rules.length - 1}
                        onClick={() => move(1)}
                      >
                        <ArrowDown size={14} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={`Remove ${name.toLowerCase()}`}
                        data-tooltip="Remove rule"
                        onClick={() => {
                          editRules((list) => {
                            list.splice(index, 1);
                          });
                          // The rule now in this place, else the one before, else Add rule.
                          const to = index < rules.length - 1 ? index : index - 1;
                          focusNext.current = () =>
                            document.getElementById(`${ids}-rule-${to}-difficulty`) ??
                            addRule.current;
                        }}
                      >
                        <X size={14} aria-hidden="true" />
                      </button>
                    </span>
                    <Problems id={`${row}-problem`} lines={lines(field)} />
                  </fieldset>
                </li>
              );
            })}
          </ol>
        )}
        <div className="rc-adds">
          <button
            ref={addRule}
            type="button"
            className="button secondary"
            disabled={targets.length === 0 || rules.length >= MAX_PLAN_ASSIGN_RULES}
            aria-describedby={`${ids}-rules-hint`}
            onClick={() => {
              const first = targets[0];
              if (first) editRules((list) => list.push(newRule(first)));
              focusNext.current = byId(`${ids}-rule-${rules.length}-difficulty`);
            }}
          >
            <Plus size={13} aria-hidden="true" />
            Add rule
          </button>
          <span id={`${ids}-rules-hint`} className="rc-unit">
            {targets.length === 0
              ? 'A rule sends slices to the fixer or a named builder. Add one to the crew first.'
              : `Up to ${MAX_PLAN_ASSIGN_RULES} rules.`}
          </span>
        </div>
        <div className="rc-row">
          <span className="rc-label">Local fallback</span>
          <span className="rc-controls">
            <label className="sa-switch">
              <input
                type="checkbox"
                checked={policy.localFallback}
                aria-describedby={described('graph.local')}
                onChange={(event) => {
                  const on = event.target.checked;
                  change((next) => setFallback(next, on));
                }}
              />
              <span>Build again on the builder</span>
            </label>
          </span>
          <p id={`${ids}-graph.local-cost`} className="rc-note">
            {costs.local}
          </p>
          <Problems id={`${ids}-graph.local-problem`} lines={lines('graph.local')} />
        </div>
      </section>

      <section className="rc-section" aria-labelledby={`${ids}-stages`}>
        <h4 id={`${ids}-stages`}>Checks per stage</h4>
        <p className="rc-note">Chosen from the checks under Hooks.</p>
        {STAGES.map((stage) => {
          const field = `graph.checks.${stage}`;
          const list = draft.graph?.checks?.[stage] ?? [];
          // A command the stage names that Hooks no longer holds shows too, so it can be unticked.
          const choices = [
            ...new Set([
              ...stageChoices(draft),
              ...list.map((item) => item.trim()).filter(Boolean),
            ]),
          ];
          return (
            <div key={stage} className="rc-row">
              <label className="rc-label" htmlFor={`${ids}-stage-${stage}`}>
                {stageWords[stage]}
              </label>
              <span className="rc-controls">
                <Select
                  id={`${ids}-stage-${stage}`}
                  value={stageMode(stage)}
                  aria-describedby={described(field)}
                  onChange={(event) =>
                    change((next) =>
                      setStage(
                        next,
                        stage,
                        event.target.value === 'all' ? null : stageChoices(next),
                      ),
                    )
                  }
                >
                  <option value="all">Every enabled check</option>
                  <option value="some">Only the ones ticked</option>
                </Select>
              </span>
              {stageMode(stage) === 'some' && (
                <fieldset className="rc-ticks" aria-label={`${stageWords[stage]} checks`}>
                  {choices.length === 0 ? (
                    <span className="rc-unit">No checks in Hooks, so this stage runs none.</span>
                  ) : (
                    choices.map((command) => (
                      <label key={command} className="rc-tick">
                        <input
                          type="checkbox"
                          checked={list.some((item) => item.trim() === command.trim())}
                          onChange={(event) => {
                            const on = event.target.checked;
                            change((next) =>
                              setStage(next, stage, tickStage(next, stage, command, on)),
                            );
                          }}
                        />
                        <span>{command}</span>
                      </label>
                    ))
                  )}
                </fieldset>
              )}
              <p id={`${ids}-${field}-cost`} className="rc-note">
                {costs[stage]}
              </p>
              <Problems id={`${ids}-${field}-problem`} lines={lines(field)} />
            </div>
          );
        })}
      </section>
    </>
  );
}

/** The draft's graph run on the sample plan, worked out again on every edit with no model call. */
export function DryRun({
  recipe,
  label,
  catalog,
}: {
  recipe: PlanRecipe;
  label: ModelLabel;
  catalog: ChatCatalogRead | null;
}) {
  const ids = useId();
  const { rows, closing, accept, total } = dryRun(recipe, catalog ?? undefined);
  return (
    <section className="rc-steps" aria-labelledby={`${ids}-dry`}>
      <h4 id={`${ids}-dry`}>Dry run</h4>
      <p className="rc-note">
        A sample plan of five slices, worked out from this draft. No model runs.
      </p>
      <ol className="rc-step-list">
        {rows.map((row, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the sample slices are fixed
          <li key={index}>
            <span className="rc-step-number" aria-hidden="true">
              {index + 1}
            </span>
            <span className="rc-step-body">
              <span>
                {row.slice}. {row.who}
              </span>
              {row.taker && (
                <span className="rc-step-model">
                  <FamilyMark family={row.taker.selection.family} />
                  {row.taker.selection.model
                    ? label(row.taker.selection.family, row.taker.selection.model)
                    : 'No model picked'}
                  , effort {row.taker.selection.effort}
                </span>
              )}
              {row.local && <span className="rc-note">{row.local}</span>}
              <span className="rc-note">
                {row.checks} Up to {row.turns} {row.turns === 1 ? 'turn' : 'turns'}.
              </span>
            </span>
          </li>
        ))}
        {closing.map(({ step, selection }, index) => (
          <li key={step}>
            <span className="rc-step-number" aria-hidden="true">
              {rows.length + index + 1}
            </span>
            <span className="rc-step-body">
              <span>{step === 'fix' ? 'Closing fix' : finalLabels[step]}</span>
              <span className="rc-step-model">
                <FamilyMark family={selection.family} />
                {label(selection.family, selection.model)}, effort {selection.effort}
              </span>
              <span className="rc-note">
                {step === 'fix'
                  ? 'One turn if there are findings.'
                  : recipe.shape === 'report'
                    ? 'One turn.'
                    : 'Up to 2 turns if the findings count needs a retry.'}
              </span>
            </span>
          </li>
        ))}
      </ol>
      {accept && <p className="rc-note">{accept}</p>}
      <p className="rc-note">{total}</p>
    </section>
  );
}
