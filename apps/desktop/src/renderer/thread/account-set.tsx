import {
  type AccountSet,
  type ChatCatalogRead,
  type ChatThread,
  CONNECTION_COPY,
  type ConnectionsRead,
} from '@crewkite/contracts';
import { useEffect, useState } from 'react';
import { handAssigned, hasSecondAccount, newThreadSet } from '../settings/connection-view.ts';
import { familyModel, onBalanceSets, readBalanceSets } from '../settings/preferences.ts';
import { connectionsChanged, useConnections } from '../settings/use-catalog.ts';
import { assignAccountSet, type ThreadSource } from './commands.ts';

/** A new thread's set, held by the view until the first send applies it. */
export type DraftAccountSet = { value: AccountSet; onChange: (set: AccountSet) => void };

/** True while the person balances new threads across sets. Off, new threads start on set 1. */
export function useBalanceSets() {
  const [balance, setBalance] = useState(() => readBalanceSets());
  useEffect(() => onBalanceSets(() => setBalance(readBalanceSets())), []);
  return balance;
}

/**
 * The set a new thread starts on and the person's pick. The pick wins once made. Until then the
 * chip shows set 1, or the suggestion while balancing is on. It moves when a reading lands, and the
 * first send applies what it shows.
 */
export function useDraftAccountSet(
  source: ThreadSource,
  catalog: ChatCatalogRead | null,
): DraftAccountSet {
  const read = useConnections(source, null);
  const balance = useBalanceSets();
  const [picked, setPicked] = useState<AccountSet | null>(null);
  const suggested = newThreadSet(catalog, read, balance, (family) => {
    const entry = catalog?.families.find((value) => value.family === family);
    return entry ? familyModel(entry) : null;
  });
  return { value: picked ?? suggested, onChange: setPicked };
}

/**
 * What the composer's set chip shows. A saved thread shows its own set and sends
 * AssignAccountSet on a pick, with the pick on screen at once. A new thread shows the draft's.
 * The chip appears once any second account is connected, and stays on a thread that already runs
 * on set 2.
 */
export function useSetChip(
  source: ThreadSource,
  thread: Pick<ChatThread, 'accountSet'> | null,
  taskId: string | null,
  draft: DraftAccountSet | undefined,
) {
  const read: ConnectionsRead | null = useConnections(source, null, taskId);
  const saved = thread?.accountSet ?? 1;
  const [picked, setPicked] = useState<AccountSet | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new saved set or thread drops the pick
  useEffect(() => setPicked(null), [saved, taskId]);
  const value = draft && !taskId ? draft.value : (picked ?? saved);
  async function choose(set: AccountSet) {
    if (draft && !taskId) return draft.onChange(set);
    if (!taskId || set === value) return;
    await assignAccountSet(source, taskId, set);
    setPicked(set);
    connectionsChanged();
  }
  return {
    shown: hasSecondAccount(read) || (!!taskId && saved === 2),
    value,
    hand: handAssigned(read, value),
    choose,
  };
}

/**
 * The set chip: 1 or 2. It names the account when a hand assignment differs from the set. The
 * Crew tab changes one provider or role. A plan lane names its own group with `label`.
 */
export function SetChip({
  value,
  hand,
  disabled,
  onChoose,
  label = CONNECTION_COPY.accountSet,
}: {
  value: AccountSet;
  hand: readonly string[];
  disabled: boolean;
  onChoose: (set: AccountSet) => void;
  label?: string;
}) {
  const names = hand.join(', ');
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset would draw a frame inside the bar
    <div
      className="th-set"
      role="group"
      aria-label={label}
      title={names ? `${CONNECTION_COPY.accountSet} ${value}. Set by hand: ${names}.` : undefined}
    >
      {([1, 2] as const).map((set) => (
        <button
          key={set}
          type="button"
          className="th-set-option"
          aria-pressed={value === set}
          disabled={disabled}
          onClick={() => onChoose(set)}
        >
          Set {set}
        </button>
      ))}
      {names && (
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a keyboard user reads the cut name from the title
        <span className="th-set-hand" tabIndex={0} title={names}>
          {names}
        </span>
      )}
    </div>
  );
}
