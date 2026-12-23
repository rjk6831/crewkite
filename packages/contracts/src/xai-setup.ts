import { z } from 'zod';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const proofId = z.string().regex(/^art_[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
/** The most turns the device keeps for the Grok counts. Older ones drop first. */
export const XAI_TURNS_KEPT = 2000;

/**
 * The Grok setup on this device. Missing row reads as off: not enabled, credit spending off,
 * and no client. Connect writes the client it checked and the proof id of
 * that copy. A row saved before proofs existed has no proof id. Sign out sets connected to false
 * and leaves the client's own sign-in alone.
 */
export const XaiSetupSchema = z.strictObject({
  profileId: z.literal('xai-grok-v1'),
  revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  enabled: z.boolean(),
  /** Builds before 1.1.0 saved a one-time preview acknowledgment. Accepted and ignored. */
  acknowledged: z.boolean().optional(),
  creditSpending: z.boolean(),
  connected: z.boolean(),
  client: z
    .strictObject({
      version: z.string().min(1).max(64),
      sha256: hash,
      executable: z.string().min(1).max(4096),
    })
    .nullable(),
  proofId: proofId.nullable().default(null),
  /**
   * The last plan reading from the client's undocumented `_x.ai/billing` method (ADR 0082).
   * Percent left is 100 minus the reported credit use, and the reset is the end of the reported
   * period. Null when the switch is off, the client answered nothing CrewKite can parse, or no
   * reading was taken.
   */
  usage: z
    .strictObject({
      remainingPercent: z.number().min(0).max(100),
      resetsAt: z.iso.datetime(),
      observedAt: z.iso.datetime(),
    })
    .nullable()
    .default(null),
  models: z.array(z.string().min(1).max(200)).max(64),
  /** What the client listed under agentCapabilities at the last Connect. Absent on older rows. */
  capabilities: z.array(z.string().min(1).max(80)).max(64).optional(),
  /** The last Connect's self-test line. Absent on older rows. */
  probe: z.string().min(1).max(400).optional(),
  /** Older builds saved this flag. Accept it when opening their settings. */
  planReading: z.boolean().optional(),
  /**
   * Each finished Grok turn in the last 7 days, oldest first: the billed tokens, the time it
   * ran and its cost in the client's ticks (1e10 ticks is one dollar). Null where the client
   * reported nothing. Absent on older rows.
   */
  turns: z
    .array(
      z.strictObject({
        at: z.iso.datetime(),
        tokens: z.number().int().min(0).nullable(),
        ms: z.number().int().min(0),
        costTicks: z.number().int().min(0).nullable(),
      }),
    )
    .max(XAI_TURNS_KEPT)
    .optional(),
});
export type XaiSetup = z.infer<typeof XaiSetupSchema>;
