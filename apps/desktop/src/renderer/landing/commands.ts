import {
  type LandingPolicy,
  type LandingRead,
  LandingReadSchema,
  type LandingRecordCheck,
  LandingRecordCheckSchema,
  PauseLandingPayloadSchema,
  ReadLandingPayloadSchema,
  ReadLandingRecordPayloadSchema,
  ResumeLandingPayloadSchema,
  SetLandingPolicyPayloadSchema,
  StartLandingPayloadSchema,
  StopLandingPayloadSchema,
  UndoLandingPayloadSchema,
} from '@crewkite/contracts';
import { read, run, type ThreadSource } from '../thread/commands.ts';

// The landing commands as the desktop sends them. Each refusal throws the controller's sentence.

export const readLanding = (
  source: ThreadSource,
  projectId: string,
  remote?: string,
): Promise<LandingRead> =>
  read(
    source,
    'ReadLanding',
    ReadLandingPayloadSchema.parse({ projectId, ...(remote ? { remote } : {}) }),
    LandingReadSchema,
  );

/**
 * `confirm` says the person read what a level that merges does. The policy then names the
 * repository that they read, and the controller refuses it when the remote names another by now.
 */
export const saveLanding = (
  source: ThreadSource,
  projectId: string,
  policy: LandingPolicy,
  confirm: boolean,
): Promise<LandingRead> =>
  read(
    source,
    'SetLandingPolicy',
    SetLandingPolicyPayloadSchema.parse({
      projectId,
      policy,
      ...(confirm ? { confirm: 'explicit' } : {}),
    }),
    LandingReadSchema,
  );

export const startLanding = (source: ThreadSource, taskId: string) =>
  run(source, 'StartLanding', StartLandingPayloadSchema.parse({ taskId }));
export const stopLanding = (source: ThreadSource, taskId: string) =>
  run(source, 'StopLanding', StopLandingPayloadSchema.parse({ taskId }));
/** Null pauses or resumes every project. */
export const pauseLanding = (source: ThreadSource, projectId: string | null) =>
  run(source, 'PauseLanding', PauseLandingPayloadSchema.parse({ projectId }));
export const resumeLanding = (source: ThreadSource, projectId: string | null) =>
  run(source, 'ResumeLanding', ResumeLandingPayloadSchema.parse({ projectId }));
export const checkRecord = (source: ThreadSource, projectId: string): Promise<LandingRecordCheck> =>
  read(
    source,
    'ReadLandingRecord',
    ReadLandingRecordPayloadSchema.parse({ projectId }),
    LandingRecordCheckSchema,
  );
export const undoLanding = (source: ThreadSource, landingId: string) =>
  run(source, 'UndoLanding', UndoLandingPayloadSchema.parse({ landingId, confirm: 'explicit' }));
