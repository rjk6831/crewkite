import {
  type LandingPolicy,
  type LandingRead,
  LandingReadSchema,
  PauseLandingPayloadSchema,
  ReadLandingPayloadSchema,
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
  taskId?: string,
): Promise<LandingRead> =>
  read(
    source,
    'ReadLanding',
    ReadLandingPayloadSchema.parse({ projectId, ...(taskId ? { taskId } : {}) }),
    LandingReadSchema,
  );

/** `confirm` says the person read what a level that merges does. */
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
export const undoLanding = (source: ThreadSource, landingId: string) =>
  run(source, 'UndoLanding', UndoLandingPayloadSchema.parse({ landingId, confirm: 'explicit' }));
