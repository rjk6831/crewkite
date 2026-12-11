# Benchmark harness

I use this harness to compare model families and effort settings on the same small tasks. Each task comes from a real commit in this repository's history. The harness gives the task text to a chat thread through the controller, lets the turn run, and then runs the task's checks in the thread's scratch copy. It records what happened. It does not decide which family is better, and it ships no efficiency mode.

## What it measures

For each task, family, model and effort, one run file records:

- whether the checks passed, with the exit code, time and the last lines of output for each check;
- the wall time of the turn. For a turn that hit the limit, it is the time up to the limit and leaves out the wait for the stop;
- tokens in and out where the client reported them. When a client reports nothing, the field stays null and the table prints unknown. A missing report is never counted as zero, and a total shows how many tasks it leaves out;
- the number of files the turn changed;
- the findings a review turn stated on its `Findings: N` line, when I run with `--review`, with the review's own tokens in and out and totals that count the unknown ones;
- how the checks failed on the base commit, which the table shows as the base failure column;
- `spendUsd`, the dollars charged beyond the plan for the task, from the provider's own report. Zero means the task stayed inside the plan. Null means nothing was reported, and the comparison table counts those tasks as unreported and never as zero. I fill it in by hand;
- `stalls`, the stretches the task waited at a provider limit, each with a start and an end. I fill it in by hand from the thread's own record. The turn's wall time leaves the wait out, so the two never overlap;
- a `bugsFoundAfter` field. It stays null until I fill it in by hand after a later pass over the accepted changes. Null means I have not looked yet, and zero means I looked and found none.

A task that failed, errored, timed out or was left out appears in the file with its reason. The summary line counts requested, ran, passed, failed, errored, timed out and excluded tasks.

## Running it

From the repository root:

```
pnpm bench --family <family> --model <id> --effort <effort> --tasks <ids|all>
```

`--tasks` takes a comma separated list of task ids, or `all`. With `all`, a task that has no verification record is skipped and listed as an exclusion. Naming an unverified task by id runs it and marks it unverified in the file.

The run uses the clients installed and signed in on this machine, through the normal chat adapters and the controller's chat thread path. The harness makes no network calls of its own. It starts a controller on a home inside a work folder, registers a project made from the task's base commit, opens a thread, sets the thread's permission policy, sends the task text, and follows the thread until its whole workflow ends.

The work folder is made with `mkdtemp` under the system temporary directory, so it sits outside this checkout and outside every repository. Only the run files go to `--out`. The run refuses a work folder that sits inside the checkout or inside any repository, because a client working in a scratch copy there could run git against my real repository. The scratch copy has no `.git` of its own. During a run `GIT_CEILING_DIRECTORIES` names the work folder's parent, and every check gets the same variable. The clients build their own environment, so the variable above does not reach them, but each chat client launch now sets the same variable to the copy's parent itself. The location of the work folder is the second thing that keeps a client away from my checkout.

The default permission policy is allow edits. The client may edit files in the scratch copy and has to ask before it runs a command. Nobody answers during a run, so a task whose turn needs a command stops at the question. The harness records it as failed with the question as the reason and stops the turn. `--allow-all` lets the client run any command with my own permissions and prints a warning when I pass it. A command run that way can reach anything my account can reach, including files outside the scratch copy. The run file and the table name the policy the run used.

Other options:

- `--review` runs a review turn on each finished task and records its findings.
- `--timeout-minutes <n>` limits the work turn and whatever it starts. The default is 30.
- `--out <folder>` sets where the run files go. The default is `internal/bench`.
- `--keep` keeps the work folder with each task's scratch copy and check copy. Without it, the folder is removed when the run ends, and also when I stop the run with Ctrl+C.
- `--allow-all` sets the permission policy to allow all, as described above.
- `--configuration <name>` records which setup the run belongs to, for the comparison below. The names are `subscription-alone`, `crew`, `crew-two-accounts` and `local`.
- `--scripted` replaces the provider with a scripted adapter that writes each task's solution files. I use it in CI to test the mechanics. A scripted run says nothing about any model.
- `--tasks-dir <folder>` adds a folder of task files. Give it more than once to add several.

A run writes `<run id>.json` and `<run id>.md` in the output folder. `pnpm bench report <run.json>` renders the table again from the JSON, for example after I fill in `bugsFoundAfter`. That table has no spend or stall columns. They show only in `pnpm bench compare`.

## Task files

A task is one JSON file named `<id>.json`. The schema in `packages/bench/src/manifest.ts` checks it when the folder loads. The fields are:

- `id`, in lower case with hyphens, and `title`.
- `repository`: `self` for this repository, or an absolute path to another checkout on this machine.
- `base`: the commit the thread starts from. For tasks taken from history, it is the parent of the fix.
- `solution`: the commit that holds the finished change.
- `text`: what I ask the model for. I write it from the intent of the commit and never quote its diff. The schema refuses text that contains diff headers or hunk lines.
- `hidden`: files that exist at the solution commit and are copied over the base before the checks run, such as the tests that describe the change. The model never sees them.
- `checks`: commands run in the scratch copy, each with a command, arguments and a timeout. They run without a shell.
- `difficulty` (easy, medium or hard) and `tags`.
- `verification`: written by `pnpm bench verify --write`.

The checks run on my machine with no sandbox. They are commands from the task file run against code a model just wrote, with my file permissions, and they can read or write anything my account can. They get a small environment: `PATH`, a `HOME` and a `TMPDIR` inside the work folder, `LANG` and the git ceiling. My shell's other variables stay out, so provider keys and `NODE_OPTIONS` do not reach them. That limits what a check inherits and does not contain it.

A task counts as verified when its checks fail on the base with the hidden files in place and pass on the solution. `pnpm bench verify` does that for each task in clean copies made with `git archive`, and `--write` stores the result, the Node version and the names of the checks that failed on the base. A task that cannot be verified is not shipped.

In the 30 tasks shipped here, a check fails on the base in one of two ways. Nineteen fail an assertion about behavior. Eleven fail because the hidden test imports a module or an export that the change adds, so the base cannot load it and no assertion ran: `check-event-contract`, `control-socket-per-user-folder`, `desktop-notice-and-runtime-manifest`, `google-terms-gate-controller`, `local-thread-read-room`, `mention-index-and-instruction-chip`, `package-seal-staged-runtime`, `packet-names-thread-tools-when-present`, `saved-prompts-store`, `scratch-clone-checks-committed-bytes` and `scratch-clone-from-checkout`. Those still show the check does not pass without the change, and they depend on the task text to name the module and its exports. `pnpm bench verify` classes each task from the check output and stores it as `baseFailure` in the verification record. The run table shows it in the base failure column and the summary counts both kinds, so a result on the eleven reads as weaker evidence than one on the nineteen.

## Adding PULL tasks from my own checkout

PULL lives in a checkout on my Mac, so its tasks are not in this repository. To add them:

1. Make a folder outside this repository, for example `~/bench-pull/tasks`.
2. For each task, write a file with `repository` set to the absolute path of the PULL checkout, `base` as a commit before the fix and `solution` as the commit with the fix.
3. Put the tests that describe the fix in `hidden` and the command that runs them in `checks`.
4. Run `pnpm bench verify --tasks-dir ~/bench-pull/tasks --tasks all --write`. Tasks that fail to verify stay out of `all` runs.
5. Run with `--tasks-dir ~/bench-pull/tasks` and the ids.

The harness reads that checkout with `git archive` and never writes to it. A task file with an absolute `repository` that is missing, or a commit that does not exist, becomes an exclusion in the run file, so the loss is visible.

## Comparing configurations

The question I want answered is what the crew buys over one subscription on its own. I run the same verified tasks under four configurations and compare them side by side:

| Configuration | Setup |
|---------------|-------|
| One subscription alone | One provider, one account, one thread. No handoff. |
| The crew | Several providers, with the crew's roles and automatic handoff on a limit. One account per provider. |
| The crew with a second account | The crew above, with a second OpenAI and a second Anthropic account in account set 2 ([ADR 0075](adr/0075-a-second-subscription-account-per-provider.md)). Only I move a running thread to set 2, with Continue on set 2 or by choosing the set. A recipe I wrote can name set 2 for its runs. A plan lane's set is mine to choose on the plan card before Run. |
| Local | One model on this machine through the Local route. |

Each configuration is one or more run files with the same `--configuration` name. `pnpm bench compare <run.json>...` reads the files and prints one row per configuration:

- tasks run out of tasks requested, and tasks solved, which means the checks passed;
- cost per solved task: the spend beyond the plan, added up over the tasks that reported it, divided by the tasks solved. It reads "none solved" when nothing passed, and "not reported" when no task reported its spend. A configuration that stays inside its plan costs $0.00 here, and what it costs me shows in wall time and in time stalled. Subscription windows, API credits and local hardware stay separate cost domains ([ADR 0005](adr/0005-official-clients-on-user-subscriptions.md)), so no dollar figure stands in for the plan itself;
- tokens in and out, with the number of tasks that did not report them;
- wall time of the turns;
- time stalled at limits, the sum of each task's `stalls` intervals.

`compare` refuses a run file with no configuration and refuses to mix scripted and live runs in one row. A scripted row carries "(scripted)" in its label. The repository holds four small fixture files in `packages/bench/fixtures`, one per configuration, so the report has something to read in tests. Their numbers are made up and say nothing about any model.

The runner drives one thread on one model today. The subscription alone and Local configurations run with the flags above. The two crew configurations need the runner to build a crew and an account set on the thread, and I have not built that, so `--configuration` refuses `crew` and `crew-two-accounts` for now and those rows stay empty. When they exist, lanes that wait at a limit at the same time each count their own stall. I fill `spendUsd` and `stalls` in by hand after a run, the same way I fill `bugsFoundAfter`.

## Results

Results are pending live runs. I have not run any configuration against a live provider for this comparison, and I publish nothing here until the run files exist.

| Configuration | Tasks run | Solved | Cost per solved task | Tokens in | Tokens out | Wall time | Stalled at limits |
|---------------|-----------|--------|----------------------|-----------|------------|-----------|-------------------|
| One subscription alone | pending | pending | pending | pending | pending | pending | pending |
| The crew | pending | pending | pending | pending | pending | pending | pending |
| The crew with a second account | pending | pending | pending | pending | pending | pending | pending |
| Local | pending | pending | pending | pending | pending | pending | pending |

When the rows fill in, the run files and the exclusions go next to them, with the counts from each run's summary line.

## What I will claim from a run

An advantage claim needs the whole run file behind it. When I say one family or effort setting beat another, I publish the failures and the exclusions next to the passes, with the counts from the summary line. I also say how many tasks reported tokens and how many did not. A result from `--scripted` is never evidence about a model. A result with unverified tasks says so.

The harness has limits that I list here. The checks measure whether a change passes tests I chose, and they do not measure code quality. Tasks come from one repository, so they say little about other codebases. A live run depends on the installed client, its version and the account's limits on the day. Wall time includes queueing at the provider. Only a person can fill in `bugsFoundAfter`, and I count it only for the runs where I did.
