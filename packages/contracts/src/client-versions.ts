import { z } from 'zod';

// Where an installed provider client stands against the build CrewKite tested. Chat, the quota
// reader and the OpenAI and Anthropic writers accept a range of builds. The Google chat agent has
// no exact pin. A build signed by Google runs once its connect-time reads pass.

/**
 * tested: the exact tested build. newer: above it in the same major version. supported: at or
 * above the minimum and below the tested build. older: below the minimum. new-major: a later
 * major version, which CrewKite has not tested. unreadable: the version flag gave no version.
 * missing: no client on the search path. untrusted: the file failed an owner or mode check.
 * unavailable: this computer or its settings cannot run the client at all.
 */
export const ClientVersionStateSchema = z.enum([
  'tested',
  'newer',
  'supported',
  'older',
  'new-major',
  'unreadable',
  'missing',
  'untrusted',
  'unavailable',
]);
export type ClientVersionState = z.infer<typeof ClientVersionStateSchema>;

export const ClientVersionStatusSchema = z.strictObject({
  state: ClientVersionStateSchema,
  /** True when CrewKite will launch this client. */
  accepted: z.boolean(),
  /** The version the client reported, or null when none was read. */
  version: z.string().min(1).max(200).nullable(),
  tested: z.string().min(1).max(200),
  minimum: z.string().min(1).max(200),
  /** One plain line for Settings and the CLI. */
  message: z.string().min(1).max(1024),
  /**
   * Why coding cannot use the copy, in one short sentence for the coding line: the copy and the
   * check it failed, or the thread setting a writer refused. Absent when chat and the writers
   * run it.
   */
  summary: z.string().min(1).max(300).optional(),
  /** The day the protocol check last passed against the tested build. */
  checkedOn: z.string().min(1).max(40).optional(),
  /** The names the client's own handshake listed, for the version found. */
  capabilities: z.array(z.string().min(1).max(80)).max(64).optional(),
  /** The result of the connect-time self-test of the build found, in one plain line. */
  probe: z.string().min(1).max(400).optional(),
  /**
   * The label of the action that fetches CrewKite's own copy, in the provider's words. Set only
   * when no copy passes and the controller may fetch one.
   */
  fetchAction: z.string().min(1).max(80).optional(),
  /** Which copy of the client runs and what CrewKite fetched, for one line on the card. */
  copy: z
    .strictObject({
      /** search-path: where a terminal finds it. provider-app: inside the provider's desktop app. */
      place: z.enum(['search-path', 'provider-app', 'crewkite']),
      path: z.string().min(1).max(4096),
      /** The newest copy CrewKite fetched into its own folder and still holds. */
      fetched: z
        .strictObject({ version: z.string().min(1).max(200), at: z.string().min(1).max(40) })
        .nullable(),
      /**
       * The last copy CrewKite does not use, with the reason as one sentence. signIn: the copy
       * waits for the person's sign-in, which Connect starts.
       */
      notUsed: z
        .strictObject({
          version: z.string().min(1).max(200),
          reason: z.string().min(1).max(300),
          signIn: z.literal(true).optional(),
        })
        .nullable(),
    })
    .optional(),
});
export type ClientVersionStatus = z.infer<typeof ClientVersionStatusSchema>;

/**
 * The status line without the desktop card's buttons, for the terminal and a chat turn's error,
 * which have neither Check again nor the fetch action. The fix stays. The fetch offer is always
 * the line's last sentence.
 */
export function clientFixLine(status: Pick<ClientVersionStatus, 'message' | 'fetchAction'>) {
  const offer = status.fetchAction ? status.message.indexOf(` Or press ${status.fetchAction}`) : -1;
  const line = offer < 0 ? status.message : status.message.slice(0, offer);
  return line.replaceAll(', then press Check again.', '.');
}

/**
 * Check again on a provider card: forget what CrewKite read about the family's client and find it
 * afresh. It changes no task or authority, so it carries no expected revision. `fetch` is the
 * card's fetch action, the only press that fetches when no copy is on the device.
 */
export const CheckProviderClientPayloadSchema = z.strictObject({
  family: z.enum(['openai', 'anthropic', 'google']),
  fetch: z.literal(true).optional(),
});
