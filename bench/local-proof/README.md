# Local context benchmark

The primary task adds a tag filter to the existing bench CLI. The source and test file list is pinned to a CrewKite commit. The exact task and acceptance tests can be read here. During a trial, the runner puts only the original project files and its syntax check in the model's checkout.

See [the method](primary/method.md), [task](primary/task.md) and [results](results.md). The checkout promotion fixture is the earlier calibration.

## Rerun

Use Node 24 on macOS with Git, the LM Studio app and its CLI, and the recorded model loaded at 8,192 tokens. Use a fresh trial directory on every run. Use the original source checkout with installed dependencies for grading. Pin that checkout to the commit in primary/source.txt. Keep a separate 1.0.0 source checkout for the CrewKite arm.

Set up the dependency folder once. It sits outside each model checkout and uses the original source checkout's already installed Node packages.

```zsh
local_proof_deps=/absolute/path/to/original-dependency-checkout
local_proof_root=/private/tmp/crewkite-local-trials
mkdir -p "$local_proof_root/node_modules/@crewkite"
for local_proof_package in client contracts testkit; do
  ln -s "$local_proof_deps/packages/$local_proof_package" "$local_proof_root/node_modules/@crewkite/$local_proof_package"
done
ln -s "$local_proof_deps/apps/controller" "$local_proof_root/node_modules/@crewkite/controller"
ln -s "$local_proof_deps/packages/bench/node_modules/zod" "$local_proof_root/node_modules/zod"
```

Prepare the first chat trial and open its prompt as plain text. Paste the full prompt into a fresh native chat and submit it. Save the assistant message if one completes. The chat runner applies full file blocks without editing the answer.

```zsh
node bench/local-proof/primary/prepare.mjs "$local_proof_root/a1"
shasum -a 256 "$local_proof_root/a1/prompt.txt"
node bench/local-proof/apply-chat.mjs "$local_proof_root/a1/checkout" "$local_proof_root/a1/reply.md"
node bench/local-proof/primary/run-grade.mjs "$local_proof_root/a1/checkout" "$local_proof_deps"
```

When chat refuses the input, keep its error and grade the untouched checkout. Repeat in new chats and checkouts. For the plain agent, start the interactive CLI and allow access to the disposable checkout. The launcher checks the outer sandbox before running. It records local predictions separately from the CLI transcript. When the first turn stops, exit the interactive CLI and run the grader. Use the same steps at 16,384 after reloading the same model, then restore the original context and parallel setting.

```zsh
node bench/local-proof/primary/prepare.mjs "$local_proof_root/b1"
node bench/local-proof/primary/run-b.mjs "$local_proof_root/b1" 8192 "$local_proof_deps"
node bench/local-proof/primary/run-grade.mjs "$local_proof_root/b1/checkout" "$local_proof_deps"
```

Use the pinned 1.0 source and the recorded 8,192-token load for the CrewKite trial. The runner connects the real controller to Local in an isolated home, uses a Tandem crew on the same model and asks the controller to run its plan. It leaves the final thread and scratch path in the trial folder. Use an isolated process with only loopback access to LM Studio and the disposable controller socket when running the controller.

```zsh
local_proof_candidate=/absolute/path/to/pinned-candidate
node bench/local-proof/primary/prepare.mjs "$local_proof_root/c1"
node bench/local-proof/primary/launch-c.mjs "$local_proof_candidate" "$local_proof_root/c1"
local_proof_copy="$(jq -r .scratch "$local_proof_root/c1/runtime-exit.json")"
node bench/local-proof/primary/run-grade.mjs "$local_proof_copy" "$local_proof_deps"
```

The grader runs the two original test files and two outside-checkout acceptance cases after the model has stopped. The pass condition is exit zero.
