import { z } from 'zod';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const proofId = z.string().regex(/^art_[0-7][0-9A-HJKMNP-TV-Z]{25}$/);

/**
 * The Grok preview on this device. Missing row reads as off: not enabled, no acknowledgment,
 * credit spending off, and no client. Connect writes the client it checked and the proof id of
 * that copy. A row saved before proofs existed has no proof id. Sign out sets connected to false
 * and leaves the client's own sign-in alone.
 */
export const XaiSetupSchema = z.strictObject({
  profileId: z.literal('xai-grok-v1'),
  revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  enabled: z.boolean(),
  acknowledged: z.boolean(),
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
   * The last plan limit from `grok usage --json`. Null when that command did not report one.
   * remainingPercent is what is left of the one shared pool.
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
});
export type XaiSetup = z.infer<typeof XaiSetupSchema>;
