# Local context benchmark

I use the existing bench CLI as the primary workload. It has real fixtures, a versioned report and an offline test suite. A task tag starts in the manifest, crosses selection and CLI parsing, and reaches both report formats. The file list includes the implementations behind those paths, their existing tests and two real task manifests. The files come from the commit at the top of source.txt. The syntax check is the only added file in the checkout before a trial.

The checkout promotion fixture was an earlier calibration. The loaded tokenizer counted 2,582 tokens for the plain chat input and 2,649 after applying the model's user-message template. That left 5,543 tokens in the 8,192-token window before any app-level instructions. I ran no model trials with that fixture. The same tokenizer counted 20,373 tokens for the primary input and 20,440 with the model template. Its complete source exceeds the 8,192-token window by 12,248 tokens. The primary source set and grader were chosen before any model trials.

## Trial setup

Use the same LM Studio model key and quantization throughout. Use a fresh chat and a fresh checkout for each trial. Run one trial at a time. Prepare each trial with prepare.mjs. It checks the source out from the pinned Git commit, keeps the grader outside the checkout and puts the canonical chat prompt beside it. Keep installed workspace dependencies outside the source checkout. Do not add hidden tests to the running workspace.

- A runs in the native chat with the exact text of prompt.txt. Use the model's whole message when it answers. Run apply-chat.mjs against a saved copy of the reply and grade the resulting checkout. Apply only complete file blocks and keep the raw reply. If the chat refuses the input, keep the actual refusal and grade the untouched checkout.
- B uses the same task.md text and source tree with an interactive general coding agent in local mode and no task slicing. If the installed CLI cannot run against the local server, use the CrewKite Solo builder directly and report the change of baseline before collecting its three trials.
- B2 uses the B baseline at 16,384 tokens if the machine can load that window safely. If a wider context is unavailable, record the failure to load and provider facts. Restore the original load after B2.
- C uses a CrewKite 1.0 candidate, the Tandem graph and the same Local model for every role. Use the original 8,192-token window. Configure the committed node local-proof-smoke.mjs check for intermediate slices. Run the full grader after the controller finishes. The experiment may use the configured CrewKite plan and check controls. Preserve the plan and check results as evidence.

Run three trials per arm. Grade with grade.mjs. It runs the existing two test files and the two outside-checkout acceptance cases. Save each exit status and actual outcome. Record timing, model calls, input and output tokens, peak call context, loaded memory, product build and graph or recipe when the runner reports them. Leave unobserved values unknown. Keep handling and grading the same across repeats, including when a baseline succeeds.
