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
4. Save. Merge and deploy ask once more before they are saved.

From a terminal:

```text
crewkite landing set <project-id> --level pull-request --allow 'src/**' --allow 'test/**' --check "pnpm test"
crewkite landing show <project-id>
```

The [CLI guide](../apps/cli/README.md#landing) lists every option.

The thread needs a crew in Balanced or Glide. A thread in Manual never lands. By default the reviewer must come from a provider that wrote none of the change, so a crew needs two connected providers.

For Merge, the base branch on GitHub must require at least one status check, posted by a GitHub app such as GitHub Actions. I recommend three settings there:

- Require status checks before merging. CrewKite refuses to merge without this one.
- Require branches to be up to date before merging. It closes the short gap in which someone else's push can reach the base right before a merge.
- Require a person's review for the paths you never want merged unread, through a code owners file. GitHub then blocks those merges, and the landing is held.

For a deploy, the workflow file must be on the base branch and accept a manual start (`workflow_dispatch`). Its keys stay on GitHub. If its environment asks for an approval, the run waits for that person.

## What has to hold

A landing starts when the thread's work finishes. It goes through these steps in order, on one exact commit.

1. The rules read the change. Anything in the next section is held for you.
2. A review of these exact files has no open findings. If there is none yet, CrewKite asks the crew's reviewer for one.
3. The checks pass on the commit, in a copy of the project.
4. The commit is pushed to a branch of its own, and the pull request opens. Its text says that no person read the change.
5. GitHub's required checks pass, nobody asked for changes, and the base has not moved.
6. The merge names the commit. If the head moved, GitHub refuses it.
7. The checks on the base pass after the merge. Then the deploy workflow runs, where the level includes it.

When a check fails or the review finds something, CrewKite asks the crew's fixer for one fix and a new review, and starts again at step 1. When the base moved, it goes into the change, and the steps run again.

## What always waits for you

These rules have no switch:

- Files and folders whose names start with a dot, CI workflows, Git hooks, and instruction files that coding agents read
- What the checks run: test and lint settings, build files, scripts in `package.json`, and script files that a check's command names
- Deploy settings, container files, infrastructure folders and database migrations
- Text shaped like a key or a password, and files with the names keys are kept under
- Links, submodules, files that became programs, and files that are not text
- Hidden characters, and words that mix Latin and Cyrillic letters
- Comments that silence a check, and tests that were removed, skipped or narrowed to a few

These wait until you allow them:

- Changed lines in existing tests. New tests may land.
- Added, removed or updated dependencies.
- Runs that a loop started.

A held change stays in the thread. Read it there, then accept it yourself, or choose Try again after you fix what held it.

## Limits

| Limit | Default | At the limit |
|-------|---------|--------------|
| Repairs | 2 | The landing is held. |
| Minutes | 60 | Held. The time after a merge counts on its own. |
| Merges a day | 5 | Held. Start it again on the next day, which begins at midnight UTC. |
| Files | 40 | Held. |
| Lines added and removed | 1,000 | Held. |
| Usage kept | 20% | No repair starts on a provider with less than this left. |

A usage stop on the thread still applies to every repair. A repair never moves work to another account of the same provider.

## Stop, pause and undo

- Stop landing, over the composer, ends the thread's landing and keeps the thread out until you choose Land this thread.
- Writing in the thread holds its landing. The next finished change starts a new one.
- Pause this project and Pause every project, in Settings, end what runs and land nothing until you resume.
- If a check fails on the base after a merge, or a deploy fails, landing pauses in that project. You resume it.
- Undo opens a pull request that reverts the merge. You merge it. Nothing takes a deploy back.

A write that has already left this computer cannot be called back. Stop is read again right before each one.

You cannot loosen the rules, start a landing or resume while a model turn runs in any thread. A model with a shell could otherwise do it for you.

## The record

Settings > Project > Landing lists the last landings with every step, the commit, the pull request and the reason a change was held. `crewkite landing log <project-id>` prints the same. The record outlives the thread and goes when you remove the project. The webhook posts an event when a change lands and when one is held.

## What it does not protect against

- A bad change in ordinary code, inside the paths you allowed, that passes your checks and gets past the review. Your checks decide how often that happens.
- A model that runs `git push` or `gh` itself. A coding client with a shell runs as you, and under Allow all the Anthropic client has no sandbox. Branch protection on GitHub is the boundary that holds there. Keep Allow all off in projects that merge on their own.
- A check that runs a script which calls another script. CrewKite holds the first one. Add the others under Waits for you.
- Text that misleads the reviewer. That is why a clean review is needed and never enough.
