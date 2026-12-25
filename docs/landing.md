# Landing

Landing takes a finished change from a thread to a branch, a pull request, a merge or a deploy with no person in between. It is a setting per project, and it starts off. With it off, Accept, push and merge stay your clicks. [Proposed ADR 0087](adr/0087-a-change-lands-without-me-only-inside-rules-i-saved.md) records why it works this way.

I tested it against throwaway repositories with a scripted model and a pretend GitHub. It has not merged or deployed on GitHub yet, so start with a project you can afford to fix by hand.

## Levels

| Level | What happens on its own | What stays yours |
|-------|-------------------------|------------------|
| Off | Nothing. | Everything. |
| Accept to a branch | A change that meets the rules goes to a new local branch. Nothing leaves this computer. | Push and merge. |
| Open a pull request | The branch is pushed and a pull request opens. | The merge. |
| Merge | The pull request merges once GitHub's required checks pass. | Undo, and anything that is held. |
| Merge and deploy | After the merge and its checks, CrewKite starts the GitHub workflow you name. | The same. |

## Set it up

1. Open Settings > Project > Landing and pick a level.
2. Name at least one check, such as `pnpm test`. It runs on the exact commit that would go out, after the thread's own checks. Commands with shell syntax are refused.
3. Fill in May land with the folders where you would accept a change you have not read. Start narrow, such as `docs/**` or `src/reports/**`.
4. Save. Merge and deploy ask once more before they are saved. The question names the repository and lists the rules you agree to.

Merge and deploy count until you quit CrewKite. After each start, open Settings > Project > Landing, read the rules and choose Confirm these rules. Until then nothing lands in that project, and a thread with a finished change says so. [Who can loosen the rules](#who-can-loosen-the-rules) explains why.

A check runs code that nobody has read yet, and it runs as you. That code can read your files and use every sign-in on this computer, `gh` included. The review and the rules come first, but neither is a sandbox. Turn landing on where you would run a model's code unread.

The rules hold for the repository the remote names when you save them. If the remote points at another repository later, every landing is held until you save the rules again. If it changes while the question is open, the save is refused, because you agreed to the repository the question named.

From a terminal:

```text
crewkite landing set <project-id> --level pull-request --allow 'src/**' --allow 'test/**' --check "pnpm test"
crewkite landing show <project-id>
```

The [CLI guide](../apps/cli/README.md#landing) lists every option. A terminal can set levels up to a pull request. Merge and deploy are switched on in the CrewKite window.

The thread needs a crew in Balanced or Glide. A thread in Manual never lands. By default the reviewer must come from a provider that wrote none of the change, so a crew needs two connected providers.

For Merge, the base branch on GitHub must require at least one status check, posted by a GitHub app such as GitHub Actions. I recommend three settings there:

- Require status checks before merging. CrewKite refuses to merge without this one.
- Require branches to be up to date before merging. It closes the short gap in which someone else's push can reach the base right before a merge.
- Require a person's review for the paths you never want merged unread, through a code owners file. GitHub then blocks those merges, and the landing is held.

For a deploy, the workflow file must be on the base branch and accept a manual start (`workflow_dispatch`). Its keys stay on GitHub. If its environment asks for an approval, the run waits for that person.

## What has to hold

A landing starts when the thread's work finishes. It goes through these steps in order, on one exact commit.

1. The rules read the change and every commit it would push. Anything in the next section is held for you.
2. A review of these exact files has no open findings. If there is none yet, CrewKite asks the crew's reviewer for one.
3. The checks pass on the commit, in a copy of the project.
4. The commit is pushed to a branch of its own, and the pull request opens. Its text says that no person read the change.
5. GitHub's required checks pass, nobody asked for changes, and the base has not moved. A required check that GitHub skipped is no pass. All of this is read once more right before the merge.
6. The merge names the commit. If the head moved, GitHub refuses it.
7. The checks on the base pass after the merge. Then the deploy workflow runs, where the level includes it. If no check passes on the merge itself, the deploy does not start and the landing is held.

When a check fails or the review finds something, CrewKite asks the crew's fixer for one fix and a new review, and starts again at step 1. When the base moved, it goes into the change, and the steps run again.

## What always waits for you

These rules have no switch:

- Files and folders whose names start with a dot, CI workflows, Git hooks, and instruction files that coding agents read
- What the checks run: test, lint and build settings and the files they load, scripts in `package.json`, and the scripts, local actions and modules that your checks, your workflows and your build files name. A tool that is a package of the project counts too when a check calls it by its package or program name, as `npx acme-check` does, or when a lint or test setting loads it. The call may stand in a script, a recipe or a command that a script starts. For such a package CrewKite holds the files its `package.json` names as programs and entry points. A short name under `imports` in `package.json`, such as `#lint`, leads to its file as well. CrewKite reads all these names on the base, where the change cannot edit them, and follows them from script to script.
- A package that is added, removed or renamed, and any field of a `package.json` that may change what an install or a check runs, such as its version, programs and entry points. An install links a package of the project under its name, so a new name can put it where a test tool was.
- Deploy settings, container files, infrastructure folders and database migrations
- Text shaped like a key or a password, and files with the names keys are kept under. A key that one commit added and a later one removed still counts, because both commits would be pushed.
- Links, submodules, files that became programs, and files that are not text
- Hidden characters, line breaks only a program sees, and words that mix Latin letters with Cyrillic or Greek ones that look the same
- Comments that silence a check, a line that ends a program as a success, and tests that were removed, skipped or narrowed to a few

These wait until you allow them:

- Any kind of file CrewKite does not know as source, documentation, markup or style, such as JSON, YAML, SQL or a file with no extension. It may hold settings. The same goes for source in a project's own `scripts`, `tools`, `bin`, `build` and `config` folders. Name the kind under May land to let it through, as `src/locales/*.json` does. If the list was empty, add `**` too, so every other path stays allowed.
- Changed lines in existing tests. New tests may land.
- Added, removed or updated dependencies. Where you allow them, a change can also replace a tool your checks use, so a green check proves less.
- Runs that a loop started.

These lists are long and still miss cases. When a rule is unsure, it holds. A held change stays in the thread. Read it there, then accept it yourself, or choose Try again after you fix what held it.

## Limits

| Limit | Default | At the limit |
|-------|---------|--------------|
| Repairs | 2 | The landing is held. |
| Minutes | 60 | Held. The time after a merge counts on its own. |
| Merges a day | 5 | Held. Start it again on the next day, which begins at midnight UTC. |
| Files | 40 | Held. |
| Lines added and removed | 1,000 | Held. |
| Usage kept | 20% | No repair starts on a provider with less than this left. |

One set of limits covers a landing and all its repairs. A repair that is still running when the time is up starts no landing of its own. A usage stop on the thread still applies to every repair. A repair never moves work to another account of the same provider.

## Stop, pause and undo

- Stop landing, over the composer, ends the thread's landing and keeps the thread out until you choose Land this thread.
- Writing in the thread holds its landing. The next finished change starts a new one.
- Pause this project and Pause every project, in Settings, end what runs and land nothing until you resume.
- If a check fails on the base after a merge, or a deploy fails, landing pauses in that project. You resume it.
- Undo opens a pull request that reverts the merge. You merge it. Nothing takes a deploy back.

Stop is read again right before each write. A write that has already left this computer cannot be called back. If a merge was on its way, CrewKite records what GitHub did, counts it, and offers Undo. It still reads the checks on the base, and it starts no deploy.

## Who can loosen the rules

A model's shell and your own checks run as you, so they can call the same command line you do. Tighter rules, Stop and Pause work from anywhere at any time. Letting more through does not:

- Where changes may merge or deploy, only the CrewKite window can loosen the rules, start a landing or resume. The window marks each of these requests with a secret that it shares with its controller alone. The secret is in no file, and a terminal has none. If you started the controller yourself, no window has it either, and CrewKite asks you to quit and open the app. When a window finds a controller that it did not start, the Landing settings say so wherever changes may merge, because the program that started it may have given its own yes.
- Rules that let changes merge count once you confirm them in the window. CrewKite keeps that yes in the memory of the controller it started, for exactly those rules, and in no file. Tighter rules keep the yes, wherever they come from.
- At the lower levels a terminal can do it while no turn, check, preview or other command of a project runs. The window does not have to wait.

The rules themselves are in CrewKite's database, a file that every program of yours can write. A level written there, an older copy of the file put back, or rules saved through a controller that another program started let nothing merge, because the yes is missing. The app never keeps one of these requests to send again, so none can be planted among the ones it does keep. A pause holds while CrewKite runs, even if its row leaves the database.

I pay for this with one confirmation per project at each start. A program could change the rules before you confirm them, so read the ones the question lists.

## The record

Settings > Project > Landing lists the last landings with every step, the commit, the pull request and the reason a change was held. `crewkite landing log <project-id>` prints the same. The record outlives the thread and goes when you remove the project. The webhook posts an event when a change lands and when one is held.

## What it does not protect against

- A bad change in ordinary code, inside the paths you allowed, that passes your checks and gets past the review. Your checks decide how often that happens.
- Code that fools its own check. A required check on GitHub runs the workflow and the scripts you reviewed, and those run the change's code. CrewKite holds the plain ways to end a check early. It cannot know every one. A job that tests from outside the changed code, such as one that calls a running build, is harder to fool.
- What unread code does while a check runs it. It has your files, your network and your sign-ins, so it could push or merge with `gh` by itself.
- A program that runs as you and wants more than CrewKite's own switches. It can merge with `gh`, send CrewKite the ordinary merge that your click sends, read the app's memory, click in its window, change CrewKite's files, or start a controller of its own and merge through that one while it runs. The window's yes stops a script that calls CrewKite or edits its database to switch merging on. It is no sandbox.
- The same program while merging is on. The records a landing works from are in the database: the review, the checks that passed here, the merges counted today and the threads you kept out. Whoever writes there can forge them and bring a change past the gates on this computer. The check that GitHub requires runs on GitHub and still has to pass.
- A change to the database that loosens a level below merge. The most it can reach is an open pull request.
- A model that runs `git push` or `gh` itself. A coding client with a shell runs as you, and under Allow all the Anthropic client has no sandbox. Branch protection on GitHub is the boundary that holds there. Keep Allow all off in projects that merge on their own.
- A script name that is put together while a check runs, or that sits in a language CrewKite does not follow. Add such files under Waits for you.
- A tool of the project that is not called by its path or as a package of `package.json`. CrewKite does not follow a program that `pyproject.toml` declares, or one that `cargo run -p` or `cargo run --bin` picks. It does not follow a name that another settings file maps to a file, such as `paths` in a `tsconfig.json`. Add the tool's folder under Waits for you.
- Ordinary source that a check program imports. CrewKite holds the programs and the settings files, and the files those name to run or to load. Past that is the code the checks are there to judge, so holding it would hold most changes. The same goes for what a `conftest.py` imports, and for the other files of a tool package behind its programs and entry points. If a helper of your tests or a tool of yours sits in a source folder, add it under Waits for you.
- Text that misleads the reviewer. That is why a clean review is needed and never enough.
