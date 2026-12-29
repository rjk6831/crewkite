import { z } from 'zod';

// What a program that runs in the sandbox may reach. The controller sets the limits and the
// operating system holds them (Proposed ADR 0091).

export const MAX_SANDBOX_SITES = 20;

/**
 * A site, as a plain name such as registry.npmjs.org, or `*.` and a name for every site under it.
 * An address, a port or a whole top level is refused.
 */
export const SandboxSiteSchema = z
  .string()
  .max(253)
  .regex(/^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/);

export const SandboxLimitsSchema = z.strictObject({
  /** The sites the program may reach. Empty for none. */
  sites: z.array(SandboxSiteSchema).max(MAX_SANDBOX_SITES),
});
export type SandboxLimits = z.infer<typeof SandboxLimitsSchema>;

/**
 * The sandbox a run was in, with the sites it asked for and did not get. At night a project's own
 * list and the one of the time away count together.
 */
export const SandboxedRunSchema = z.strictObject({
  sites: z.array(SandboxSiteSchema).max(2 * MAX_SANDBOX_SITES),
  refused: z.array(z.string().min(1).max(253)).max(MAX_SANDBOX_SITES),
});
export type SandboxedRun = z.infer<typeof SandboxedRunSchema>;
