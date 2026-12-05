import { z } from 'zod';
import {
  type DesignTokens,
  DesignTokensSchema,
  flattenTokens,
  isReferenceToken,
  MAX_GROUP_TOKENS,
  ModifiersSchema,
  SchemaOneTokensSchema,
  TokenGroupSchema,
  TokenPathSchema,
  tokenProblem,
} from './design-tokens.ts';

// A project's design system. The canonical copy is a file in the project at a path the person
// picks, so people and every tool read the same source. The controller records each saved version
// and its hash, delivers the current one to every writing role, and checks changed files against
// its tokens. Tokens follow the W3C design tokens community format where it fits: `$type`,
// `$value` and `$description`, with dimension and duration values as `{ value, unit }`. Colors are
// CSS color strings, which is what every import source already holds. design-tokens.ts holds the
// token model, its modes and the functions that resolve them.

const id = (prefix: string) =>
  z.string().regex(new RegExp(`^${prefix}_[0-7][0-9A-HJKMNP-TV-Z]{25}$`));
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const timestamp = z.iso.datetime();
const line = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine(
      (value) => value.isWellFormed() && !/\p{Cc}/u.test(value),
      'One line of text without control characters.',
    );
const projectPath = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (path) =>
      path.isWellFormed() &&
      !/\p{Cc}/u.test(path) &&
      !path.startsWith('/') &&
      !/^[a-z]:/i.test(path) &&
      !path.includes('\\') &&
      !path
        .split('/')
        .some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git'),
    'A design system file is a relative path inside the project.',
  );

/** The most bytes a design system takes as JSON. */
export const DESIGN_SYSTEM_BYTES = 256 * 1024;
/** The most findings one design check reports. */
export const MAX_DESIGN_FINDINGS = 500;

const doLines = z.array(line(300)).max(20);
export const DesignComponentSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  name: line(80),
  do: doLines,
  dont: doLines,
  example: z.string().min(1).max(2000),
});
export type DesignComponent = z.infer<typeof DesignComponentSchema>;
export const DesignRuleSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  text: line(500),
  do: doLines,
  dont: doLines,
  example: z.string().min(1).max(2000),
});
export type DesignRule = z.infer<typeof DesignRuleSchema>;

const uniqueIds = (items: readonly { id: string }[]) =>
  new Set(items.map((item) => item.id)).size === items.length;
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
// A group in a group: an object under a top-level group that holds no `$value`.
const nestsGroups = (tokens: Record<string, unknown>) =>
  Object.values(tokens).some(
    (group) =>
      isObject(group) &&
      Object.values(group).some((child) => isObject(child) && !('$value' in child)),
  );

/** The schema numbers this version reads. */
export const DESIGN_SCHEMAS = [1, 2] as const;

export const DesignSystemSchema = z
  .strictObject({
    // Schema 1 is the shape 0.3.0 reads. A file that needs references, nested groups or modes is
    // schema 2, which 0.3.0 refuses at this key, so it never reads half a file.
    schema: z.literal(DESIGN_SCHEMAS, {
      error: 'This file needs a newer CrewKite. This version reads design system schemas 1 and 2.',
    }),
    // The schema number picks the rules for the tokens, so they are read below, once it is known.
    tokens: z.custom<DesignTokens>(isObject, 'Tokens are an object of six groups.'),
    /** Modes: values that change with theme, contrast, density, motion or brand. */
    modifiers: ModifiersSchema.optional(),
    components: z.array(DesignComponentSchema).max(100).refine(uniqueIds, 'Component IDs differ.'),
    rules: z.array(DesignRuleSchema).max(100).refine(uniqueIds, 'Rule IDs differ.'),
  })
  .superRefine((system, context) => {
    // Schema 1 reads with 0.3.0's rules, so a file 0.3.0 saved reads as it did there, a value in
    // braces included. Schema 2 reads references and nested groups.
    if (system.schema === 1 && (system.modifiers !== undefined || nestsGroups(system.tokens))) {
      context.addIssue({
        code: 'custom',
        message: 'Schema 1 holds no nested groups or modes. Save it as schema 2.',
        path: ['schema'],
      });
      return;
    }
    const tokens = (system.schema === 1 ? SchemaOneTokensSchema : DesignTokensSchema).safeParse(
      system.tokens,
    );
    if (!tokens.success) {
      for (const issue of tokens.error.issues)
        context.addIssue({
          code: 'custom',
          message: issue.message,
          path: ['tokens', ...issue.path],
        });
      return;
    }
    const problem = tokenProblem(system);
    if (problem)
      context.addIssue({ code: 'custom', message: problem.message, path: problem.field });
  })
  .refine(
    (system) => new TextEncoder().encode(JSON.stringify(system)).byteLength <= DESIGN_SYSTEM_BYTES,
    'A design system stays within its byte bound.',
  );
export type DesignSystem = z.infer<typeof DesignSystemSchema>;

/**
 * The lowest schema that holds a system: 2 once it uses a reference, a nested group or a mode, else
 * 1. Saving writes this number, so a system that needs nothing new stays readable by 0.3.0. A system
 * read as schema 1 holds no references, since there a value in braces is plain text.
 */
export function designSchemaFor(
  system: Pick<DesignSystem, 'tokens' | 'modifiers'> & { schema?: 1 | 2 },
): 1 | 2 {
  const nested = flattenTokens(system.tokens).some(
    ({ path, token }) =>
      path.split('.').length > 2 || (system.schema !== 1 && isReferenceToken(token)),
  );
  return nested || Object.keys(system.modifiers ?? {}).length > 0 ? 2 : 1;
}

/**
 * The system as the controller saves it: under the lowest schema that holds it, and without a
 * modes key that holds no modifier.
 */
export function canonicalDesignSystem<
  T extends Pick<DesignSystem, 'tokens' | 'modifiers'> & { schema?: 1 | 2 },
>(system: T): T & { schema: 1 | 2 } {
  const { modifiers, ...rest } = system;
  const kept = modifiers && Object.keys(modifiers).length > 0 ? { modifiers } : {};
  const out = { ...rest, ...kept } as unknown as T;
  return { ...out, schema: designSchemaFor(out) };
}

/**
 * How the design check holds a project's threads. off: no check runs. report: findings are recorded
 * and shown, the gate passes and Accept goes ahead. refuse: an open finding fails the gate, sends
 * the fixer and refuses Accept until the person settles it.
 */
export const DesignEnforcementSchema = z.enum(['off', 'report', 'refuse']);
export type DesignEnforcement = z.infer<typeof DesignEnforcementSchema>;

/** Where the project's design system lives and which saved version is current. */
export const DesignSystemRecordSchema = z.strictObject({
  projectId: id('prj'),
  path: projectPath,
  version: z.number().int().min(1),
  /** hashCanonical(system) of the saved version. Findings and turns name a version by it. */
  versionHash: hash,
  /** Writing roles receive the system. On by default once a system exists. */
  delivery: z.boolean(),
  /** A first save starts in report. A system saved before enforcement existed keeps refuse. */
  enforcement: DesignEnforcementSchema,
  updatedAt: timestamp,
});
export type DesignSystemRecord = z.infer<typeof DesignSystemRecordSchema>;

export const DesignFindingIdSchema = id('dsf');
export const DesignFindingRuleSchema = z.enum([
  'raw-color',
  'off-scale-spacing',
  'unknown-font',
  'off-scale-radius',
  'unknown-shadow',
]);
/**
 * open: new. sent: given to the fixer. allowed: kept once with a reason. updated: a saved version
 * covers it. resolved: the file no longer has it.
 */
export const DesignFindingStateSchema = z.enum(['open', 'sent', 'allowed', 'updated', 'resolved']);
export const DesignFindingSchema = z
  .strictObject({
    id: DesignFindingIdSchema,
    taskId: id('tsk'),
    file: projectPath,
    line: z.number().int().min(1),
    rule: DesignFindingRuleSchema,
    /** The literal the check found, such as `#3b82f6` or `13px`. */
    found: line(200),
    nearestToken: TokenPathSchema.nullable(),
    state: DesignFindingStateSchema,
    reason: line(500).nullable(),
    /** The design system version the file was checked against. */
    versionHash: hash,
  })
  .refine(
    (finding) => finding.state !== 'allowed' || finding.reason !== null,
    'A finding allowed once says why.',
  );
export type DesignFinding = z.infer<typeof DesignFindingSchema>;

/** Saves a new version after the person confirmed the diff. A stale expected version refuses. */
export const SaveDesignSystemPayloadSchema = z.strictObject({
  projectId: id('prj'),
  path: projectPath,
  body: DesignSystemSchema,
  /** The version the edit started from. Zero for the first save. */
  expectedVersion: z.number().int().nonnegative(),
  confirm: z.literal('explicit'),
});
// A nested token path runs to 396 characters.
const changed = z.array(z.string().min(1).max(400)).max(2000);
/**
 * What a save changed, by token path, `component:<id>`, `rule:<id>`, `mode:<modifier>` for its
 * default and `mode:<modifier>.<context>` for the values a context sets.
 */
export const DesignSystemSavedSchema = z.strictObject({
  record: DesignSystemRecordSchema,
  added: changed,
  changed,
  removed: changed,
});
export type DesignSystemSaved = z.infer<typeof DesignSystemSavedSchema>;

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const VIEW_ORIGIN = 'http://127.0.0.1';
const onOrigin = (path: string) => {
  try {
    return new URL(path, VIEW_ORIGIN).origin === VIEW_ORIGIN;
  } catch {
    return false;
  }
};
const loopback = (value: string) => {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && LOOPBACK.has(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
};

/** The most views one preview shoots. */
export const MAX_PREVIEW_VIEWS = 6;
/** One page of the preview. The image the reviewer gets carries its name. */
export const DesignPreviewViewSchema = z.strictObject({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  path: z
    .string()
    .min(1)
    .max(500)
    .refine(
      (path) =>
        path.isWellFormed() &&
        !/[\p{Cc}\s\\]/u.test(path) &&
        path.startsWith('/') &&
        !path.startsWith('//') &&
        onOrigin(path),
      'A view path starts with one / and stays on the preview address.',
    ),
});
/**
 * The local server the screenshot check shoots after a writing turn. The command serves the
 * project from the thread's copy and follows the rules for a check command a person adds. The
 * address is plain http on this computer, so a view can never reach another host.
 */
export const DesignPreviewSchema = z.strictObject({
  command: line(500),
  url: z
    .string()
    .max(200)
    .refine(loopback, 'The preview answers on http at localhost, 127.0.0.1 or [::1].'),
  views: z
    .array(DesignPreviewViewSchema)
    .min(1)
    .max(MAX_PREVIEW_VIEWS)
    .refine(
      (views) => new Set(views.map((view) => view.name)).size === views.length,
      'View names differ.',
    ),
});
export type DesignPreview = z.infer<typeof DesignPreviewSchema>;

export const DesignScreenshotRequestSchema = z.strictObject({
  projectId: id('prj'),
  expected: DesignPreviewSchema.pick({ url: true, views: true }),
});
export type DesignScreenshotRequest = z.infer<typeof DesignScreenshotRequestSchema>;
export const DESIGN_SCREENSHOT_BYTES = 2 * 1024 * 1024;
const screenshotName = DesignPreviewViewSchema.shape.name;
const screenshot = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('captured'),
    name: screenshotName,
    png: z
      .base64()
      .startsWith('iVBORw0KGgo')
      .max(4 * Math.ceil(DESIGN_SCREENSHOT_BYTES / 3)),
  }),
  z.strictObject({ status: z.literal('failed'), name: screenshotName, reason: line(200) }),
]);
/** The PNGs the desktop reads from an already running project preview. */
export const DesignScreenshotsSchema = z.strictObject({
  at: timestamp,
  views: z.array(screenshot).min(1).max(MAX_PREVIEW_VIEWS),
});
export type DesignScreenshots = z.infer<typeof DesignScreenshotsSchema>;
/** Declares the project's preview, or removes it with null. It needs a saved design system. */
export const SetDesignPreviewPayloadSchema = z.strictObject({
  projectId: id('prj'),
  preview: DesignPreviewSchema.nullable(),
});

export const ReadDesignSystemPayloadSchema = z.strictObject({ projectId: id('prj') });
export const DesignSystemReadSchema = z.strictObject({
  projectId: id('prj'),
  /** Null before the first save. */
  record: DesignSystemRecordSchema.nullable(),
  system: DesignSystemSchema.nullable(),
  /**
   * The file at `record.path` against the recorded hash. invalid: it no longer parses as a design
   * system. Null before the first save.
   */
  file: z.enum(['current', 'changed', 'missing', 'invalid']).nullable(),
  /** The declared preview. Null when there is none. */
  preview: DesignPreviewSchema.nullable().default(null),
});
export type DesignSystemRead = z.infer<typeof DesignSystemReadSchema>;

/**
 * The token formats CrewKite converts a design system to and from. The first eight read and write.
 * TypeScript, Swift and Android are written only, since their projects take tokens authored
 * elsewhere.
 */
export const DesignFormatSchema = z.enum([
  'w3c-tokens',
  'css-tokens',
  'tailwind-theme',
  'figma-variables',
  'tokens-studio',
  'style-dictionary',
  'shadcn-theme',
  'sass-variables',
  'typescript',
  'swift',
  'android',
]);
export type DesignFormat = z.infer<typeof DesignFormatSchema>;
/** The formats an import reads. */
export const DESIGN_READ_FORMATS = [
  'w3c-tokens',
  'css-tokens',
  'tailwind-theme',
  'figma-variables',
  'tokens-studio',
  'style-dictionary',
  'shadcn-theme',
  'sass-variables',
] as const satisfies readonly DesignFormat[];

/**
 * What an import reads. design-system adopts a canonical design system file as it stands. The
 * first four guess a token from each value they can read. A token format refuses what it cannot
 * hold and says why.
 */
export const DesignSystemSourceSchema = z.enum([
  'css-variables',
  'tailwind-config',
  'tokens-json',
  'design-md',
  'design-system',
  ...DESIGN_READ_FORMATS,
]);
/**
 * The most files one import reads, the first included. An export of twelve brands and every mode
 * writes up to 22, and an import reads back what an export writes.
 */
export const MAX_IMPORT_FILES = 32;
/** The most notes a draft carries. */
export const MAX_IMPORT_NOTES = 200;
/** Reads a project file into a draft. It saves nothing. */
export const ImportDesignSystemPayloadSchema = z
  .strictObject({
    projectId: id('prj'),
    source: DesignSystemSourceSchema,
    path: projectPath,
    /**
     * More files read with the first, such as the other modes of a Figma export. A resolver or a
     * Tokens Studio metadata file names its own files, and the import reads those without this.
     */
    also: z
      .array(projectPath)
      .max(MAX_IMPORT_FILES - 1)
      .optional(),
  })
  .refine(
    (payload) =>
      !payload.also?.length || (DESIGN_READ_FORMATS as readonly string[]).includes(payload.source),
    { message: 'Only a token format reads more than one file.', path: ['also'] },
  );
/**
 * Asks for a draft from a description in the person's words. It saves nothing. It is a mutation,
 * so a retried key answers from its receipt and does not ask a model twice.
 */
export const DraftDesignSystemPayloadSchema = z.strictObject({
  projectId: id('prj'),
  description: z.string().min(1).max(4000),
});
/** A draft from an import or a description. Nothing is saved until SaveDesignSystem. */
export const DesignSystemDraftSchema = z
  .strictObject({
    source: z.enum([...DesignSystemSourceSchema.options, 'description']),
    /** The file an import read. Null for a draft from a description. */
    path: projectPath.nullable(),
    system: DesignSystemSchema,
    /** Values the draft could not map to a token. */
    skipped: z.number().int().nonnegative(),
    /** Why a token format skipped or repaired a value, by where the file holds it. */
    notes: z
      .array(z.strictObject({ path: line(400), reason: line(500) }))
      .max(MAX_IMPORT_NOTES)
      .optional(),
  })
  .refine(
    (draft) => (draft.source === 'description') === (draft.path === null),
    'An imported draft names its file, and a described one names none.',
  );
export type DesignSystemDraft = z.infer<typeof DesignSystemDraftSchema>;

/** The most files one export writes. Its bytes are bounded where the answer meets the frame. */
export const MAX_EXPORT_FILES = 32;
/** Writes the saved version in a token format. It writes nothing to disk. */
export const ExportDesignSystemPayloadSchema = z.strictObject({
  projectId: id('prj'),
  format: DesignFormatSchema,
});
/** The files of an export, by the path each would take. The person chooses where to save them. */
export const DesignSystemExportSchema = z.strictObject({
  projectId: id('prj'),
  format: DesignFormatSchema,
  /** The saved version the files hold. */
  version: z.number().int().min(1),
  files: z
    .array(z.strictObject({ path: projectPath, text: z.string() }))
    .min(1)
    .max(MAX_EXPORT_FILES),
});
export type DesignSystemExport = z.infer<typeof DesignSystemExportSchema>;

export const SetDesignSystemDeliveryPayloadSchema = z.strictObject({
  projectId: id('prj'),
  enabled: z.boolean(),
});
/** Switches how the design check holds the project's threads. It needs a saved design system. */
export const SetDesignEnforcementPayloadSchema = z.strictObject({
  projectId: id('prj'),
  enforcement: DesignEnforcementSchema,
});
export const RunDesignCheckPayloadSchema = z.strictObject({ taskId: id('tsk') });
export const ReadDesignFindingsPayloadSchema = z.strictObject({ taskId: id('tsk') });
/** A thread's findings, oldest first. */
export const DesignFindingsSchema = z.strictObject({
  taskId: id('tsk'),
  /** The version the newest check used. Null before any check ran. */
  versionHash: hash.nullable(),
  findings: z.array(DesignFindingSchema).max(MAX_DESIGN_FINDINGS),
});
export type DesignFindings = z.infer<typeof DesignFindingsSchema>;

export const ReadProjectDesignFindingsPayloadSchema = z.strictObject({ projectId: id('prj') });
/** A project's findings across its threads, newest first. */
export const ProjectDesignFindingsSchema = z.strictObject({
  projectId: id('prj'),
  findings: z.array(DesignFindingSchema).max(MAX_DESIGN_FINDINGS),
  /** Every finding the project holds, which may be more than `findings` lists. */
  total: z.number().int().nonnegative(),
});
export type ProjectDesignFindings = z.infer<typeof ProjectDesignFindingsSchema>;

/** The most places one scanned value lists, and the most skipped files a scan names. */
export const MAX_SCAN_PLACES = 20;
/** Reads the project's committed style files against the saved system. It writes nothing. */
export const ScanDesignProjectPayloadSchema = z.strictObject({ projectId: id('prj') });
export const DesignScanValueSchema = z.strictObject({
  rule: DesignFindingRuleSchema,
  /** The value as the first place writes it. Values that differ only in case are one value. */
  found: line(200),
  nearestToken: TokenPathSchema.nullable(),
  /** How many files hold the value, and how many lines across them. */
  files: z.number().int().min(1),
  lines: z.number().int().min(1),
  /** The first places by path and line. */
  places: z
    .array(z.strictObject({ file: projectPath, line: z.number().int().min(1) }))
    .min(1)
    .max(MAX_SCAN_PLACES),
});
export type DesignScanValue = z.infer<typeof DesignScanValueSchema>;
export const MAX_TOKEN_USAGE_FILES = 6;
/** How often the project's style files read a token's CSS variable. */
export const DesignTokenUsageSchema = z.strictObject({
  path: TokenPathSchema,
  /** The name the project reads most, or `--<group>-<path>` when it reads none. */
  variable: z.string().regex(/^--[A-Za-z0-9_-]{1,512}$/),
  reads: z.number().int().nonnegative(),
  /** File counts from the scan. The file names stop at the row or frame limit. */
  sources: z
    .strictObject({
      files: z.number().int().min(1),
      places: z
        .array(z.strictObject({ file: projectPath, reads: z.number().int().min(1) }))
        .max(MAX_TOKEN_USAGE_FILES),
    })
    .optional(),
});
export type DesignTokenUsage = z.infer<typeof DesignTokenUsageSchema>;
export const DesignProjectScanSchema = z.strictObject({
  projectId: id('prj'),
  /** The commit the scan read. Null for a project with no commit yet, which has nothing to scan. */
  commit: z
    .string()
    .regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
    .nullable(),
  /** The saved version the values were matched against. */
  versionHash: hash,
  /** Style files read. */
  files: z.number().int().nonnegative(),
  /** Style files left unread: too large, past the total, or too deeply nested to scan. */
  skipped: z.number().int().nonnegative(),
  skippedPaths: z.array(projectPath).max(MAX_SCAN_PLACES),
  /** Values that go around the system, most lines first. */
  values: z.array(DesignScanValueSchema).max(MAX_DESIGN_FINDINGS),
  /** Every value found, which may be more than `values` lists. */
  total: z.number().int().nonnegative(),
  /** Every token in file order, read or not. */
  usage: z.array(DesignTokenUsageSchema).max(TokenGroupSchema.options.length * MAX_GROUP_TOKENS),
});
export type DesignProjectScan = z.infer<typeof DesignProjectScanSchema>;
/**
 * update-system opens a draft that covers the finding. The system changes only when the person
 * confirms that draft through SaveDesignSystem.
 */
export const ResolveDesignFindingPayloadSchema = z
  .strictObject({
    findingId: DesignFindingIdSchema,
    action: z.enum(['send-to-fixer', 'allow-once', 'update-system']),
    reason: line(500).optional(),
  })
  .refine(
    (payload) => payload.action !== 'allow-once' || payload.reason !== undefined,
    'Allowing a finding once needs a reason.',
  );
