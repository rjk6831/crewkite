import {
  type AccountSet,
  accountName,
  type ChatCatalogRead,
  type ChatThread,
  CONNECTION_COPY,
  type ConnectionsRead,
} from '@crewkite/contracts';
import { useEffect, useState } from 'react';
import { familyName } from '../family-name.ts';
import {
  connectionName,
  handAssigned,
  hasSecondAccount,
  isSecondAccount,
  type KeptAccount,
  newThreadSet,
  secondAccount,
} from '../settings/connection-view.ts';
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
 * on set 2. It names the accounts that differ from the set, and once every provider with a second
 * account keeps the one it used, no pick can change anything and the chip is `fixed`.
 */
export function useSetChip(
  source: ThreadSource,
  thread: Pick<ChatThread, 'accountSet'> | null,
  taskId: string | null,
  draft: DraftAccountSet | undefined,
  kept: readonly KeptAccount[],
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
  const names = kept
    .filter(({ account }) => account !== value)
    .map(({ family, account }) => {
      const second = account === 2 && secondAccount(read, family);
      return second ? connectionName(second) : accountName(familyName(family), account);
    });
  const seconds = (read?.connections ?? []).filter(isSecondAccount);
  return {
    shown: hasSecondAccount(read) || (!!taskId && saved === 2),
    value,
    hand: [...new Set([...handAssigned(read, value), ...names])],
    fixed:
      seconds.length > 0 &&
      seconds.every(({ family }) => kept.some((account) => account.family === family)),
    choose,
  };
}

/**
 * The set chip: 1 or 2. It names each account that differs from the set. The Crew tab changes one
 * provider or role. A plan lane names its own group with `label`. A `fixed` chip only says the set
 * and why it stays.
 */
export function SetChip({
  value,
  hand,
  disabled,
  fixed = false,
  onChoose,
  label = CONNECTION_COPY.accountSet,
}: {
  value: AccountSet;
  hand: readonly string[];
  disabled: boolean;
  fixed?: boolean;
  onChoose: (set: AccountSet) => void;
  label?: string;
}) {
  const names = hand.join(', ');
  const title = [
    ...(names ? [`${CONNECTION_COPY.accountSet} ${value}, except ${names}.`] : []),
    ...(fixed ? [CONNECTION_COPY.accountKept] : []),
  ].join(' ');
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset would draw a frame inside the bar
    <div className="th-set" role="group" aria-label={label} title={title || undefined}>
      {fixed ? (
        <span className="th-set-fixed">
          Set {value}
          <span className="th-sr">. {CONNECTION_COPY.accountKept}</span>
        </span>
      ) : (
        ([1, 2] as const).map((set) => (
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
        ))
      )}
      {names && (
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a keyboard user reads the cut name from the title
        <span className="th-set-hand" tabIndex={0} title={names}>
          {names}
        </span>
      )}
    </div>
  );
}
