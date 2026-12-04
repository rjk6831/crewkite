import { type EffectLedgerEntry, EffectLedgerEntrySchema } from '@crewkite/contracts';
import { z } from 'zod';

// One effect ledger row as the controller reads it back. The store reads rows here too, to tell
// whether an open push keeps a thread, so a row it cannot parse holds nothing anywhere.

const objectId = z.string().regex(/^[a-f0-9]{40}$/);
const ref = z.string().regex(/^refs\/heads\/[^\s]{1,250}$/);

/** What a reconcile reads to learn whether the effect happened. */
export const AuthoritySchema = z.discriminatedUnion('read', [
  /** A branch in the project's own repository. */
  z.strictObject({ read: z.literal('local-ref'), ref, commit: objectId }),
  /**
   * A branch on a remote that is not GitHub, read with git ls-remote at the push URLs the push
   * went to. A remote whose URLs change later still has its result where the push sent it.
   */
  z.strictObject({
    read: z.literal('remote-ref'),
    remote: z.string().min(1).max(100),
    ref,
    commit: objectId,
    urls: z.array(z.string().min(1).max(2048)).min(1).max(16),
  }),
  /** The remote_effects row of the same ID. Its own reconcile reads GitHub. */
  z.strictObject({ read: z.literal('remote-effect') }),
  /** A webhook post. The answer to the post is the only receipt, and nothing can read it later. */
  z.strictObject({ read: z.literal('receipt') }),
]);
export type Authority = z.infer<typeof AuthoritySchema>;
export type LedgerRow = EffectLedgerEntry & { authority: Authority; processGroup: number | null };

export const LEDGER_COLUMNS =
  'id,kind,task_id,subject,authority,state,last_error,process_group,created_at,updated_at';

/** A row as SQLite returns it. Throws when any part of it does not parse. */
export function parseLedgerRow(value: Record<string, unknown>): LedgerRow {
  return {
    ...EffectLedgerEntrySchema.parse({
      id: value.id,
      kind: value.kind,
      taskId: value.task_id ?? null,
      subject: value.subject,
      state: value.state,
      lastError: value.last_error ?? null,
      createdAt: value.created_at,
      updatedAt: value.updated_at,
    }),
    authority: AuthoritySchema.parse(JSON.parse(String(value.authority))),
    processGroup: typeof value.process_group === 'number' ? value.process_group : null,
  };
}

/** The line a row that does not parse leaves in the log. */
export const unparsedLine = (id: unknown) =>
  `Effect ledger row ${String(id).slice(0, 64)} does not parse and was skipped.`;
