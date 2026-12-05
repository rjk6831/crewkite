import { z } from 'zod';
import { AcceptanceAttemptIdSchema } from './acceptance.ts';
import { RemoteEffectIdSchema, RemoteEffectKindSchema } from './github-effects.ts';

// A chat thread's Accept, a push, each GitHub write and each webhook post have one ledger row,
// written before the effect is dispatched. An open row is read against its authority before the
// same effect is tried again. The controller checks every row it reads back with these
// schemas.

const id = (prefix: string) =>
  z.string().regex(new RegExp(`^${prefix}_[0-7][0-9A-HJKMNP-TV-Z]{25}$`));

export const EffectKindSchema = z.enum(['accept', ...RemoteEffectKindSchema.options, 'webhook']);
export type EffectKind = z.infer<typeof EffectKindSchema>;

/**
 * requested: recorded, nothing dispatched yet. dispatched: the process or the post started.
 * acknowledged: the receiver answered yes and offers nothing more to read. committed: the
 * authority's own answer named the result. verified: a later read of the authority showed it.
 * unresolved: no answer CrewKite can trust, so the next try reads the authority first. refused:
 * the authority turned it away. A plain push is refused only by git's own answer, never by a
 * read. cancelled: withdrawn before dispatch.
 * settled: the person settled it by hand after checking, and `lastError` says which way. It is
 * never counted as committed or verified.
 */
export const EffectStateSchema = z.enum([
  'requested',
  'dispatched',
  'acknowledged',
  'committed',
  'verified',
  'unresolved',
  'refused',
  'cancelled',
  'settled',
]);
export type EffectState = z.infer<typeof EffectStateSchema>;
/** The open states. Startup and a retry read these against their authority. */
export const OPEN_EFFECT_STATES: readonly EffectState[] = ['requested', 'dispatched', 'unresolved'];

export const EffectLedgerEntrySchema = z.strictObject({
  /** An Accept shares its attempt's ID. Every other effect has a remote effect ID. */
  id: z.union([AcceptanceAttemptIdSchema, RemoteEffectIdSchema]),
  kind: EffectKindSchema,
  /** Null for a schedule's webhook post, which belongs to no thread. */
  taskId: id('tsk').nullable(),
  /** What the effect acts on: a ref, a remote and ref, a pull request, a run or an event. */
  subject: z.string().min(1).max(1024),
  state: EffectStateSchema,
  lastError: z.string().min(1).max(600).nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type EffectLedgerEntry = z.infer<typeof EffectLedgerEntrySchema>;
