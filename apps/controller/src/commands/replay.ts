import { type Command, landingPolicyForms } from '@crewkite/contracts';
import { hashCanonical } from '@crewkite/contracts/hash';

/** The command as each release that knows it reads it, this release first. */
const forms = (command: Command): object[] =>
  command.command === 'SetLandingPolicy'
    ? landingPolicyForms(command.payload.policy).map((policy) => ({
        ...command,
        payload: { ...command.payload, policy },
      }))
    : [command];

/**
 * Whether this command is the one a receipt was saved for. The saved digest covers the command with
 * its defaults, so a setting that came after the release that saved it would make the same command
 * look like another one.
 */
export const sameRequest = (saved: string, command: Command): boolean =>
  forms(command).some((form) => hashCanonical(form) === saved);
