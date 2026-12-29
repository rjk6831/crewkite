// The tests that need the real sandbox. A computer without its tools skips them, and a run that has
// to prove the sandbox sets CREWKITE_SANDBOX_TESTS=required. There each of them has to run and
// pass. Windows has no sandbox, so nothing sets it there.
export const SANDBOX_CASES = {
  'apps/controller/src/chat/checks-sandbox.test.ts': [
    'the real sandbox keeps a check from the home folder, the controller and the internet',
  ],
  'apps/controller/src/chat/commands-sandbox.test.ts': [
    'the real sandbox runs a command in the copy and keeps it from the rest',
  ],
  'apps/controller/src/host/sandbox-bridge.test.ts': [
    'the helpers of a controller that was killed end with the next one, and nothing else does',
  ],
  'apps/controller/src/host/sandbox.test.ts': [
    'a program in the sandbox keeps to its copy, its tools and the sites it was given',
  ],
  'apps/controller/src/landing/service-night.test.ts': [
    'a night with trouble planted in it ends with a green main and a report of all of it',
  ],
  'apps/controller/src/landing/service-sandbox.test.ts': [
    'code that lands cannot read or change anything outside its copy while a check runs it',
  ],
};

/** The files whose tests only Linux runs. Elsewhere their skip is expected. */
const LINUX_ONLY = ['apps/controller/src/host/sandbox-bridge.test.ts'];

/** Whether this run has to prove the sandbox. */
export const sandboxRequired = (env = process.env) => env.CREWKITE_SANDBOX_TESTS === 'required';

/** How a finished test ended. */
export const outcomeOf = ({ details, skip, todo }) => {
  if (skip !== undefined && skip !== false) return 'skipped';
  if (todo !== undefined && todo !== false) return 'todo';
  return details?.passed === true ? 'passed' : 'failed';
};

/**
 * What came of each sandbox test whose file ran here. `results` maps a file to its tests and how
 * each one ended. One that is not there never ran.
 */
export const sandboxOutcomes = (files, results, platform = process.platform) =>
  Object.entries(SANDBOX_CASES).flatMap(([file, names]) =>
    files.includes(file) && (platform === 'linux' || !LINUX_ONLY.includes(file))
      ? names.map((name) => ({ file, name, outcome: results.get(file)?.get(name) ?? 'not run' }))
      : [],
  );
