import {
  type AccountSet,
  type ChatCrew,
  type ChatFamily,
  type ChatFlightMode,
  type ChatPlanState,
  type GraphId,
  GraphIdSchema,
  type UsageForecastEntry,
} from '@crewkite/contracts';
import { useId, useRef, useState } from 'react';
import { familyName } from '../components.tsx';
import { SetChip } from './account-set.tsx';
import { FamilyMark } from './family-mark.tsx';
import {
  graphChoices,
  laneSet,
  type PlanSets,
  type PlanSliceView,
  planCard,
  planOverrides,
} from './plan-card.ts';
import './plan-card.css';
import { Select } from '../select.tsx';
import { allForecastLines } from './usage-stops.tsx';

export type PlanHandlers = {
  /** Runs the whole plan, or one slice. `overrides` are the families picked in Balanced. */
  onRun: (input: {
    sliceId?: number;
    overrides?: { sliceId: number; family: string; model: string }[];
  }) => Promise<void>;
  onCancel: () => Promise<void>;
  onStop: () => Promise<void>;
  /** Picks the plan's graph before Run. Null goes back to the graph the rules pick. */
  onGraph: (graphId: GraphId | null) => Promise<void>;
  /** Puts one lane on an account set before Run. */
  onSliceSet?: (sliceId: number, set: AccountSet) => Promise<void>;
};

const failure = (error: unknown) =>
  error instanceof Error ? error.message : 'The request was not accepted.';

function SliceRow({
  view,
  pick,
  onPick,
  onRun,
  lane,
  onSet,
  busy,
}: {
  view: PlanSliceView;
  pick: number | undefined;
  onPick: (index: number) => void;
  onRun: () => void;
  /** The lane's account set on this provider, or null when the provider has one account. */
  lane: (family: ChatFamily | undefined) => ReturnType<typeof laneSet>;
  onSet: (set: AccountSet) => void;
  busy: boolean;
}) {
  const { slice } = view;
  const assigned = slice.assignment;
  const candidates = view.picker;
  const chosen = candidates ? candidates[pick ?? 0] : null;
  const reason = chosen?.reason ?? assigned?.reason ?? null;
  const set = lane((chosen ?? assigned)?.family);
  return (
    <li className={`th-plan-slice is-${slice.status}`}>
      <div className="th-plan-line">
        <span className="th-plan-id">{slice.id}</span>
        <span className="th-plan-title">{slice.title}</span>
        <span className="th-plan-difficulty">{slice.difficulty}</span>
        <span className={`th-plan-status is-${slice.status}`}>
          {slice.status === 'running' && assigned ? (
            <>
              <FamilyMark family={assigned.family} />
              <span className="th-sr">{familyName(assigned.family)}, </span>
            </>
          ) : null}
          {view.statusLabel}
        </span>
        {view.canRun && (
          <button
            type="button"
            className="th-pill th-outline"
            disabled={busy}
            aria-label={`Run slice ${slice.id}: ${slice.title}`}
            onClick={onRun}
          >
            Run
          </button>
        )}
      </div>
      <div className="th-plan-route">
        {candidates ? (
          <label className="th-plan-pick">
            <span className="th-sr">Provider for slice {slice.id}</span>
            <Select
              value={pick ?? 0}
              disabled={busy}
              onChange={(event) => onPick(Number(event.target.value))}
            >
              {candidates.map((candidate, index) => (
                <option key={`${candidate.family}:${candidate.model}`} value={index}>
                  {familyName(candidate.family)} · {candidate.model}
                </option>
              ))}
            </Select>
          </label>
        ) : (
          assigned && (
            <p className="th-plan-where">
              <FamilyMark family={assigned.family} />
              {assigned.builder && `${assigned.builder} · `}
              {familyName(assigned.family)} · {assigned.model}
              {set?.fixed ? ` · Set ${set.value}` : ''}
              {set?.fixed && set.hand.length ? ` · ${set.hand.join(', ')} by hand` : ''}
            </p>
          )
        )}
        {set && !set.fixed && (
          <SetChip
            value={set.value}
            hand={set.hand}
            disabled={busy}
            label={`Account set for slice ${slice.id}`}
            onChoose={onSet}
          />
        )}
      </div>
      {reason && <p className="th-plan-reason">{reason}</p>}
      {view.waitsOn && <p className="th-plan-reason">{view.waitsOn}.</p>}
      {view.conflicts && <p className="th-plan-conflicts">{view.conflicts}.</p>}
      {view.doneWhen && <p className="th-plan-reason">{view.doneWhen}.</p>}
      {view.replan && <p className="th-plan-conflicts">{view.replan}</p>}
      {slice.openFinding && <p className="th-plan-conflicts">{slice.openFinding}</p>}
    </li>
  );
}

/**
 * The plan the orchestrator proposed and the controller assigned. The card follows the flight
 * mode: Manual waits for Run on a slice or Run plan, Balanced waits for Run plan with a provider
 * pick per slice, and Glide runs on its own and offers Stop.
 */
export function PlanCard({
  plan,
  flight,
  onRun,
  onCancel,
  onStop,
  onGraph,
  onSliceSet,
  crew,
  sets = null,
  forecast = [],
}: {
  plan: ChatPlanState;
  flight: ChatFlightMode;
  crew: ChatCrew | null;
  /** The thread's set and the providers with a second account. Null hides every lane's set. */
  sets?: PlanSets | null;
  /** The usage forecast of the slices the plan has not run, per provider. */
  forecast?: readonly UsageForecastEntry[];
} & PlanHandlers) {
  const view = planCard(plan, flight);
  const forecastLines = view.runPlan ? allForecastLines(forecast) : [];
  const graphLineId = useId();
  const picking = useRef(false);
  const [picks, setPicks] = useState<Record<number, number>>({});
  // A lane's set shows the person's pick at once. The key names the plan, so a new card starts
  // from what the controller holds.
  const [chosenSets, setChosenSets] = useState<Record<string, AccountSet>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function act(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(failure(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="th-plan" aria-label="Plan">
      <header className="th-plan-head">
        <h3>Plan</h3>
        <p className="th-plan-summary">{view.summary}</p>
      </header>
      <p className="th-plan-goal" title={plan.goal}>
        {plan.goal}
      </p>
      {view.graph && (
        <p className="th-plan-reason" id={graphLineId}>
          {view.graph}
        </p>
      )}
      {view.pickGraph && (
        <div className="th-plan-pick">
          <Select
            aria-label="Graph for this plan"
            aria-describedby={view.graph ? graphLineId : undefined}
            value={plan.graph?.rule === 'person' ? (plan.graph.graphId ?? '') : ''}
            onChange={(event) => {
              // The control keeps focus while the controller answers, and a second pick waits.
              if (picking.current) return;
              picking.current = true;
              const graphId = GraphIdSchema.safeParse(event.target.value).data ?? null;
              void act(() => onGraph(graphId)).finally(() => {
                picking.current = false;
              });
            }}
          >
            <option value="">By rule</option>
            {graphChoices(crew).map((choice) => (
              <option key={choice.id} value={choice.id} disabled={choice.disabled}>
                {choice.label}
              </option>
            ))}
          </Select>
        </div>
      )}
      <ol className="th-plan-slices">
        {view.rows.map((row) => (
          <SliceRow
            key={row.slice.id}
            view={row}
            pick={picks[row.slice.id]}
            busy={busy}
            onPick={(index) => setPicks((current) => ({ ...current, [row.slice.id]: index }))}
            onRun={() => void act(() => onRun({ sliceId: row.slice.id }))}
            lane={(family) => {
              const lane = laneSet(plan, row.slice, onSliceSet ? family : undefined, sets);
              const key = `${plan.orchestratorTurnId}:${row.slice.id}`;
              const chosen = chosenSets[key];
              return lane && chosen && !lane.fixed ? { ...lane, value: chosen, hand: [] } : lane;
            }}
            onSet={(set) =>
              void act(async () => {
                await onSliceSet?.(row.slice.id, set);
                const key = `${plan.orchestratorTurnId}:${row.slice.id}`;
                setChosenSets((current) => ({ ...current, [key]: set }));
              })
            }
          />
        ))}
      </ol>
      {forecastLines.length > 0 && (
        <ul className="th-plan-forecast" aria-label="Usage forecast">
          {forecastLines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
      {(view.runPlan || view.cancel || view.stop) && (
        <div className="th-plan-actions">
          {view.runPlan && (
            <button
              type="button"
              className="th-button"
              disabled={busy}
              onClick={() => {
                const overrides = planOverrides(plan, picks);
                void act(() => onRun(overrides.length > 0 ? { overrides } : {}));
              }}
            >
              Run plan
            </button>
          )}
          {view.cancel && (
            <button
              type="button"
              className="th-pill th-outline"
              disabled={busy}
              onClick={() => void act(onCancel)}
            >
              Cancel
            </button>
          )}
          {view.stop && (
            <button
              type="button"
              className="th-pill th-outline"
              disabled={busy}
              onClick={() => void act(onStop)}
            >
              Stop
            </button>
          )}
        </div>
      )}
      {error && (
        <p className="th-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
