import { SandboxManager } from '@anthropic-ai/sandbox-runtime';

/** Why this computer cannot run the real sandbox, or false when it can. */
export const missing =
  process.platform === 'win32' || !SandboxManager.isSupportedPlatform()
    ? 'no sandbox on this system'
    : SandboxManager.checkDependencies().errors.join(', ') || false;

// CI sets this where the sandbox has to be proven. A missing tool then ends the file, because a
// skip would read like a pass.
if (missing && process.env.CREWKITE_SANDBOX_TESTS === 'required')
  throw new Error(`This run has to test the real sandbox and cannot: ${missing}.`);
