import { CONNECTION_COPY, type Connection, type ConnectionsRead } from '@crewkite/contracts';
import { familyName } from '../family-name.ts';
import {
  type ApiBudgetState,
  apiAccountLabel,
  apiBudgetState,
  apiFigure,
  budgetDollars,
  capBudgetState,
} from '../usage-presentation.ts';
import './api-usage.css';

function SpendRow({
  name,
  state,
  total = false,
}: {
  name: string;
  state: ApiBudgetState;
  total?: boolean;
}) {
  const figure = apiFigure(state);
  const unpriced =
    !!state.spend?.unreportedTurns && !state.spend.reported && !state.spend.estimated;
  const limit = total ? 'cap' : 'budget';
  const value =
    unpriced && state.budget !== null
      ? `${figure.forms[0]} · ${budgetDollars(state.budget)} ${limit}`
      : figure.forms[0];
  return (
    <div className="th-api-row" data-tone={figure.tone}>
      <div className="th-api-line">
        <strong>{name}</strong>
        <span className="st-api-amount" data-tone={figure.tone}>
          {value}
        </span>
      </div>
      {figure.fill !== null && !unpriced && (
        <span className="usage-gauges-meter" aria-hidden="true">
          <span className="usage-gauges-meter-fill" style={{ width: `${figure.fill * 100}%` }} />
        </span>
      )}
      <small>{total ? figure.long.replaceAll('budget', 'cap') : figure.long}</small>
    </div>
  );
}

export function ApiTotal({ read }: { read: ConnectionsRead }) {
  if (!read.budgets) return null;
  return (
    <section className="usage-gauges-card th-api-usage" aria-label="Shared API spend">
      <SpendRow name="All APIs this month" state={capBudgetState(read)} total />
    </section>
  );
}

// A disconnected API can still have spend against this month's shared cap.
export function ApiUsage({ read, apis }: { read: ConnectionsRead; apis: readonly Connection[] }) {
  return (
    <div className="th-api-usage">
      {apis.map((connection) => {
        const label = apiAccountLabel(connection, read);
        const status =
          connection.readiness === 'ready'
            ? ''
            : connection.readiness === 'disconnected'
              ? 'Disconnected'
              : 'Check sign-in';
        const name = [
          `${familyName(connection.family)} API`,
          label === CONNECTION_COPY.apiLabel ? null : label,
          status,
        ]
          .filter(Boolean)
          .join(' · ');
        return (
          <SpendRow
            key={connection.connectionId}
            name={name}
            state={apiBudgetState(read, connection.connectionId)}
          />
        );
      })}
    </div>
  );
}
