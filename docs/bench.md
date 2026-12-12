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
- `spendUsd`, the dollars charged beyond the plan for the task, from the provider's own report. Zero means the task stayed inside the plan. Null means nothing was reported, and the comparison table counts those tasks as unreported and never as zero. I fill it in by hand, except in a crew run, which writes zero when every turn ran on a subscription and credit spending was off when the run started;
- `stalls`, the stretches the task waited at a provider limit, each with a start and an end. I fill it in by hand from the thread's own record, except in a crew run, which writes it from the thread. The turn's wall time leaves the wait out, so the two never overlap;
- a `bugsFoundAfter` field. It stays null until I fill it in by hand after a later pass over the accepted changes. Null means I have not looked yet, and zero means I looked and found none.

A task that failed, errored, timed out or was left out appears in the file with its reason. The summary line counts requested, ran, passed, failed, errored, timed out and excluded tasks.

## Direct client

The direct arm sends the task on standard input to the installed Anthropic client in a clean copy. It uses the current sign-in and allows file edits. The model and effort in the run file are the requested values. The dry run lists each snapshot without starting a client.

```sh
pnpm bench --configuration claude-code --model "$MODEL" --effort high --dry-run
```

A failed client can still leave a diff. I grade those edits and keep the failure. Input totals include Anthropic cache reads and writes. Older reports get a separate row when their counts predate that change.

## Measuring the final diff

I measure the answer on a separate copy before the grading files go in. The same code runs for a thread and for the direct Anthropic client. Git counts changed files and lines added and removed, with renames counted as a removal and an addition. New ignored files stay out. A binary file counts once and adds no lines. New dependencies are distinct package names added to the root pnpm or npm lockfile, including transitive dependencies. An upgrade alone adds none.

I run the project's Biome lint or check and TypeScript no-emit commands on the base and the answer with the same installed tools. The harness reads simple `lint` and `typecheck` or `types` scripts. It does not execute arbitrary wrappers. Matching a diagnostic by path, rule or code and message keeps a line shift from counting as a new error. A second occurrence still counts. When an edit changes a package manifest, workspace definition or lockfile, I leave both diagnostic totals unknown. The installed packages can only represent one side.

I pin Semgrep 1.189.0 and the [local rules](../packages/bench/semgrep.yml) so every configuration gets the same checks even when the registry changes. The scanner belongs to the bench. Install it in a separate environment and keep its executable on PATH for the run.

```sh
python3 -m venv internal/bench-tools
internal/bench-tools/bin/python -m pip install -r packages/bench/requirements.txt
export PATH="$PWD/internal/bench-tools/bin:$PATH"
```

For a live run I scan only changed JavaScript and TypeScript files on each side. The rules flag direct eval, assignment to innerHTML and debugger statements. I compare matched bytes by path and rule and count new matches by severity. These rules cover a small set of mistakes. They cannot establish that a change is safe.

A missing tool, an unsupported command or lockfile, or an incomplete scan leaves the corresponding measure unknown. A scripted run leaves the scanner field unknown. Older run files have no quality field.

## Running it

From the repository root:

```
pnpm bench --family <family> --model <id> --effort <effort> --tasks <ids|all>
```

`--tasks` takes a comma separated list of task ids, or `all`. With `all`, a task that has no verification record is skipped and listed as an exclusion. Naming an unverified task by id runs it and marks it unverified in the file.

The run uses the clients installed and signed in on this machine, through the normal chat adapters and the controller's chat thread path. The harness makes no network calls of its own. It starts a controller on a home inside a work folder, registers a project made from the task's base commit, opens a thread, sets the thread's permission policy, sends the task text, and follows the thread until its whole workflow ends.

The work folder is made with `mkdtemp` under the system temporary directory, so it sits outside this checkout and outside every repository. Only the run files go to `--out`. The run refuses a work folder that sits inside the checkout or inside any repository, because a client working in a scratch copy there could run git against my real repository. The scratch copy has no `.git` of its own. During a run `GIT_CEILING_DIRECTORIES` names the work folder's parent, and every check gets the same variable. The clients build their own environment, so the variable above does not reach them, but each chat client launch now sets the same variable to the copy's parent itself. The location of the work folder is the second thing that keeps a client away from my checkout.

The default permission policy is allow edits. The client may edit files in the scratch copy and has to ask before it runs a command. The harness allows the controller's pinned visible checks on the thread. A changed command still needs approval. Nobody answers during a run, so a task whose turn needs a command stops at the question. The harness records it as failed with the question as the reason and stops the turn. `--allow-all` lets the client run any command with my own permissions and prints a warning when I pass it. A command run that way can reach anything my account can reach, including files outside the scratch copy. The run file and the table name the policy the run used.

Other options:

- `--rules v2` uses the current defaults. `--rules v1` loads the first twelve rules with their original scope wording. `--rules off` switches off every optional rule. Mandatory instructions still apply. The run records the catalogue version and the digest the controller reports before work starts. Use a dedicated bench home. The runner restores the earlier switches on exit, but killing the process can leave them set for the run.
- `--repeat 3` runs each selected task three times. Each attempt starts in a fresh copy on a new thread. The run keeps each result and its repetition number. Compare groups attempts on the same task and shows the spread. Old files without a rules digest remain separate.
- `--review` runs a review turn on each finished task and records its findings.
- `--timeout-minutes <n>` limits the work turn and whatever it starts. The default is 30.
- `--out <folder>` sets where the run files go. The default is `internal/bench`.
- `--keep` keeps each task's scratch copy. A check copy with hidden files is removed before the next attempt. Without it, the folder is removed when the run ends, and also when I stop the run with Ctrl+C.
- `--allow-all` sets the permission policy to allow all, as described above.
- `--crew <file>`, `--home <folder>` and `--dry-run` belong to the two crew configurations and are described under Running a crew.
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
- `visibleChecks`: optional commands for the working thread, such as `["node --test test/cart.test.ts"]`. I keep hidden paths and grading filters out of these commands. With a hidden suite each command must name one visible Node, Python or Go test file on the base. The controller also uses the project's detected lint and type checks. Without an explicit list the harness looks for single-file test commands whose files are already in the base. Tasks without hidden files can also name a test script such as `pnpm test`, a Node suite, pytest, Cargo, Go or Make tests. The solution's hidden files go only into a separate grading copy after the work.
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
| The crew with a second account | The crew above, with a second OpenAI and a second Anthropic account in account set 2 ([ADR 0075](adr/0075-a-second-subscription-account-per-provider.md)). Only I move a running thread to set 2, with Continue on set 2 or by choosing the set. A recipe I wrote can name set 2 for its runs. A plan lane's set is mine to choose on the plan card before Run. The bench follows that rule: a live run asks me before it moves a thread to set 2 and sends Continue only on my yes. |
| Local | One model on this machine through the Local route. |

Each configuration is one or more run files with the same `--configuration` name. `pnpm bench compare <run.json>...` reads the files and prints a separate row for each combination of configuration and writing rules. I read these columns together.

- tasks run out of tasks requested, and tasks solved, which means the checks passed;
- cost per solved task: the spend beyond the plan, added up over the tasks that reported it, divided by the tasks solved. It reads "none solved" when nothing passed, and "not reported" when no task reported its spend. A configuration that stays inside its plan costs $0.00 here, and what it costs me shows in wall time and in time stalled. Subscription windows, API credits and local hardware stay separate cost domains ([ADR 0005](adr/0005-official-clients-on-user-subscriptions.md)), so no dollar figure stands in for the plan itself;
- tokens in and out, with the number of tasks that did not report them;
- wall time of the turns;
- time stalled at limits, the sum of each task's `stalls` intervals.

`compare` refuses a run file with no configuration and refuses to mix scripted and live runs in one row. A scripted row carries "(scripted)" in its label. The repository holds four small fixture files in `packages/bench/fixtures`, one per configuration, so the report has something to read in tests. Their numbers are made up and say nothing about any model.

The subscription alone and Local configurations run one thread on one model with the flags above. The two crew configurations build a crew on the thread, as described next. When lanes wait at a limit at the same time, each counts its own stall. I fill `spendUsd` and `stalls` in by hand after a single-thread run, the same way I fill `bugsFoundAfter`.

### Running a crew

`--configuration crew` and `--configuration crew-two-accounts` build a crew on each task's thread before the task text goes in. The crew comes from `--crew <file>`, a JSON crew in the shape a saved crew has:

```json
{
  "name": "bench crew",
  "members": [
    { "role": "builder", "selection": { "family": "openai", "model": "<model id>", "effort": "high" } },
    { "role": "reviewer", "selection": { "family": "anthropic", "model": "<model id>", "effort": "high" } }
  ]
}
```

The runner sets the crew with the flight mode glide, which runs the chain to its end and turns automatic handoff on, so a limit moves the message to the next provider the thread's handoff mode ranks first. A crew can include an orchestrator and named builders. Add a `graph` beside `members` to run the same assignment and review policy as a manual change recipe. The graph uses the recipe format. Its checks must name visible commands on the task. The runner changes nothing about how work moves between accounts or stops at a budget. It sends the same commands I would send and records what the controller does.

A new home has no provider connected, so a live crew run takes `--home <folder>`, a CrewKite home where OpenAI and Anthropic are connected, and the CLI refuses a live crew run without it. For `crew-two-accounts` that home also holds both second accounts, signed in and checked. I prepare it once, apart from my own home. From a checkout I start the desktop on it. `pnpm desktop` builds first and needs `pnpm desktop:install` once to fetch the Electron binary:

```
CREWKITE_HOME=$HOME/bench-home CREWKITE_PROFILE=$HOME/bench-profile pnpm desktop
```

Both folders have to sit inside my home folder and apart from each other. In Settings > App > Providers I press Connect on the OpenAI and Anthropic cards. With the desktop still running, I add each second account from a terminal:

```
pnpm crewkite connections add --subscription openai --confirm --home $HOME/bench-home
pnpm crewkite connections add --subscription anthropic --confirm --home $HOME/bench-home
```

Each command prints the connection ID and the sign-in line for that account's own folder. I run the line in my terminal, sign in, and then run:

```
pnpm crewkite connections check <connection-id> --home $HOME/bench-home
```

A home has one controller, so I quit the desktop on it before a run. The run reads the connection records when it starts and refuses to go on when a second account the crew needs is not ready, or when credit spending is on for any account, since the run records spend beyond the plan as zero.

The command for a live pass:

```
CREWKITE_HOME=$HOME/bench-home pnpm bench --configuration crew-two-accounts --crew $HOME/bench/crew.json --home $HOME/bench-home --tasks all
```

The controller finds the provider folders and clients through the environment, so a run refuses `--home` unless `CREWKITE_HOME` names the same folder. With `--configuration crew` the command runs the same crew on the first sign-ins only. `--home` also works for the single-thread configurations. A live run on `--home` adds a project and a task for each bench task to that home and leaves them there. `--dry-run` takes the same flags, sets `CREWKITE_HOME` the same way, and prints what the run would launch, then stops. It starts no controller, signs in nowhere, reads no credential and calls no provider. It reads the crew file and the task commits. For two tasks it prints:

```
Dry run. Nothing was started: no controller, no sign-in, no credential read, no provider call.
Configuration: crew-two-accounts
Crew bench crew, flight mode glide, automatic handoff on a limit:
  builder    openai <model id> high. Set 1: OpenAI account 1, the first sign-in, set 2: OpenAI account 2
  reviewer   anthropic <model id> high. Set 1: Anthropic account 1, the first sign-in, set 2: Anthropic account 2
Account set 2 is OpenAI account 2 and Anthropic account 2. The run checks that each one the crew uses is ready in the home when it starts, and refuses to start when one is not.
Choice: When every provider in set 1 is at a limit and set 2 has room, the runner asks you in the terminal and sends Continue on set 2 only when you answer yes. The record says person.
Home: /Users/me/bench-home
Permission policy: allow-edits
Launches: 2, each a new thread on set 1, in this order.
  check-allow-for-thread: builder on OpenAI account 1, reviewer on Anthropic account 1
  cli-typed-model-id: builder on OpenAI account 1, reviewer on Anthropic account 1
```

Each thread starts on set 1. In `crew-two-accounts`, when every provider in set 1 is at a limit and set 2 has room, the thread holds a set pause, and [ADR 0075](adr/0075-a-second-subscription-account-per-provider.md) leaves the move to my click. A live run asks me on the terminal, `<task>: every provider in set 1 is at a limit. Continue on set 2? [y/N]`, and sends Continue on set 2 only when I answer yes. It asks at most once for each task and only about set 2. Any other answer, a closed input and an input that is not a terminal leave the task at the limit, recorded as failed. Ctrl+C at the prompt stops the run. The stall then includes the time I took to answer. It writes my yes under `choices` with the source `person`, and the rule in the run's `crew.choiceRule`. It sends nothing else for me: no choice of set at the start, no move back to set 1 and no credit switch. In `crew` there is no second account to move to, so a task with every provider at its limit ends there, unsolved, and the runner does not wait for a reset.

A crew run records these for each task:

- solved or not, from the checks, run when the builder finished even if a later step stopped at a limit;
- `spendUsd`, zero for a task whose turns all ran on a subscription;
- tokens, summed over the turns, unknown when any turn reported none;
- wall time, time inside turns, with overlapping lane time counted once;
- `stalls`, one for each limit: the account that reached it, the reset time the provider gave, the start, and the end. A stall starts when a turn ends on a limit and ends when the next turn starts. When no turn starts, it ends when the run stops waiting and says `run-ended`;
- `crew.turns`, every turn, including the lanes, with its slice and step where present, role, provider, model, effort, account (1 is the first sign-in, 2 the second account), state, stop reason, time and tokens;
- `crew.handoffs`, every change of account after a limit, with the turn it followed and whether the controller made it on its own, I did with a yes (`person`), or a scripted run did (`scripted-click`);
- `crew.choices`, each Continue on set 2 the run sent, with who answered.

`--scripted` with a crew configuration builds the same crew on scripted OpenAI and Anthropic clients, with a scripted second account for each when the configuration has them, and needs no crew file. Its limits follow a made-up pattern over the order of the tasks, repeating every four: no limit, OpenAI account 1 capped, both first sign-ins capped, and every first sign-in capped for the reviewer step only. When a scripted turn hits its limit, the runner writes a 0% weekly reading for that first sign-in, as the provider's own reading would show, so the controller does not pick it again. Nobody is there to answer the set 2 question, so a scripted run answers yes for me and records `scripted-click`. The run file and the table say scripted, `compare` labels the row scripted and counts the scripted set 2 clicks in its label, and the numbers say nothing about any model.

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
