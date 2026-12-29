# Landing

Landing takes a finished change from a thread to a branch, a pull request, a merge or a deploy with no person in between. It is a setting per project, and it starts off. With it off, Accept, push and merge stay your clicks. [Proposed ADR 0087](adr/0087-a-change-lands-without-me-only-inside-rules-i-saved.md) records why it works this way.

I tested it against throwaway repositories with a scripted model and a pretend GitHub. It has not merged or deployed on GitHub yet, so start with a project you can afford to fix by hand.

## Levels

| Level | What happens on its own | What stays yours |
|-------|-------------------------|------------------|
| Off | Nothing. | Everything. |
| Accept to a branch | Landing creates a local branch. It does not push the branch or open a pull request. | Push and merge. |
| Open a pull request | The branch is pushed and a pull request opens. | The merge. |
| Merge | The pull request merges once GitHub's required checks pass. | Undo, and anything that is held. |
| Merge and deploy | After the merge and its checks, CrewKite starts the GitHub workflow you name. | The same. |

A local branch limits what Landing publishes. A review can still send code to the provider you choose, and a check can send what it reads to a site you allow.

## One approval, before the work

The security decision comes first, while you are here and can think about it. You say what may merge and deploy: which paths, on which checks, reviewed by whom, up to what size and how often. You approve those rules once. After that no change asks you for a click. Each one has to prove that it keeps the rules, and it merges and deploys if it does.

| | You decide it once, up front | What each change has to show |
|---|---|---|
| Merge | The rules, and one yes that names the repository and the base. | The exact commit keeps every rule, and the checks GitHub requires pass. |
| Deploy | The same yes, with the workflow you name. | The merge is on the base, and its checks pass there. |
| A night away | One fingerprint for the projects you pick, in a [night pass](#at-night). | The same as by day. |

A change that does not keep a rule waits for you, and the others go on. If you would rather look at some of them, set a [spot check](#spot-checks), or keep the level at Open a pull request and merge yourself.

## Set it up

1. Open Settings > Project > Landing and pick a level.
2. Name at least one check, such as `pnpm test`. It runs on the exact commit that would go out, after the thread's own checks. Commands with shell syntax are refused.
3. Fill in May land with the folders where you would accept a change you have not read. Start narrow, such as `docs/**` or `src/reports/**`.
4. For Merge or Merge and deploy, choose the project's [scanner](#the-scanner). It must be a program you trust. It runs as you, outside the sandbox. If you have no scanner, choose Open a pull request or Accept to a branch.
5. Save. Merge and deploy ask once more before they are saved. The question names the repository and lists the rules you agree to. That one approval covers every change inside them.

Switching Landing off clears the paths to the scanner and your [hooks](#your-own-hooks). Set them again when you switch it back on.

Merge and deploy count until you quit CrewKite. After each start, open Settings > Project > Landing, read the rules and choose Confirm these rules. Until then nothing lands in that project, and a thread with a finished change says so. [Who can loosen the rules](#who-can-loosen-the-rules) explains why.

A check runs code that nobody has read yet. So while landing is on, every check of the project runs in a sandbox, by day too, whether a landing or a reply started it. A program in it sees the copy, a home and a temporary folder of its own, and the tools on your search path. Your home folder, your sign-ins and CrewKite's own files are hidden. The checks can reach sites you list under Sites the checks reach, such as `registry.npmjs.org`. While you are away they can also reach sites on the Away list. A check can send what it reads to a site on that list, so name a registry and no site where anyone can post. [The sandbox](away.md#the-sandbox) says more.

The sandbox works on macOS and Linux, and Linux needs Bubblewrap, `socat` and `ripgrep`. CrewKite attacks it before it switches landing on, and says what is missing when it does not hold. Windows has none yet, so landing stays off there. A check that needs your files, a browser or Docker fails in the sandbox. Let GitHub run that one.

The rules hold for the repository the remote names when you save them. If the remote points at another repository later, every landing is held until you save the rules again. If it changes while the question is open, the save is refused, because you agreed to the repository the question named.

From a terminal:

```text
crewkite landing set <project-id> --level pull-request --allow 'src/**' --allow 'test/**' --check "pnpm test"
crewkite landing set <project-id> --site registry.npmjs.org
crewkite landing show <project-id>
```

The [CLI guide](../apps/cli/README.md#landing) lists every option. A terminal can set levels up to a pull request. Merge and deploy are switched on in the CrewKite window.

The thread needs a crew in Balanced or Glide. A thread in Manual never lands. Where changes merge or deploy by themselves, the reviewer must come from a provider that wrote none of the change, so a crew needs two connected providers. That has no switch. At the two lower levels it is the default, and you can allow any reviewer.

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
5. A change gets in line to merge when CrewKite records its open pull request. When you start a stopped change again, it joins the line again. The next change waits until the one in front has landed, was held or was stopped.
6. On its turn, what merged ahead of it goes into the change, and the steps run again on the result.
7. GitHub's required checks pass, nobody asked for changes, and the base has not moved. A required check that GitHub skipped is no pass. All of this is read once more right before the merge.
8. The merge names the commit. If the head moved, GitHub refuses it.
9. The checks on the base pass after the merge. Then the deploy workflow runs, where the level includes it. If no check passes on the merge itself, the deploy does not start and the landing is held.

When a check fails or the review finds something, CrewKite asks the crew's fixer for one fix and a new review, and starts again at step 1. A change that waits in line repairs its own failed checks there and keeps its place, and its minutes do not run.

## Work on the same files

Where changes merge by themselves, two changes to one file don't run side by side. The work that began first goes first.

- A part of a loop's plan waits before it starts when an earlier change works on a file it names. The thread says which change and which file. The other parts go on.
- A loop whose plan names no files waits for every earlier change, and later loops wait for it. Ask for the files in the recipe's request if you want more done in a night.
- The list a loop works through counts as one of its files, whether its plan names it or not. Each run ticks its item there.
- A finished change that shares a file with an earlier one waits before its gates, and its minutes do not run. Then it takes the newer base in, and the review and the checks run on the result.
- A loop that changed a file its plan did not name is held for you when another change works on that file.

The wait ends when the change in front has landed, was stopped or is held. A change held for you keeps nobody waiting. Threads you work in yourself always start. [Proposed ADR 0109](adr/0109-work-on-the-same-files-waits.md) records the decision.

## What always waits for you

These rules have no switch:

- Files and folders whose names start with a dot, CI workflows, Git hooks, and instruction files that coding agents read
- Any change but a tick in a checklist that one of the project's loops works through. A run could otherwise give the loop its next job.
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

  There is a middle way for levels that merge. A changed dependency may land if GitHub knows no security hole in it. Right before the merge CrewKite asks GitHub which packages the exact commit adds, and holds the change when one has an advisory of any severity. It also holds when GitHub gives no answer or leaves out a package the lock file adds, and for vendored folders. GitHub answers for public repositories with the dependency graph on. A private one needs GitHub Advanced Security, and without it every such change waits. A malicious package that nobody has reported yet passes.

  CrewKite follows two lock files for this, `package-lock.json` of version 3 and `pnpm-lock.yaml`. Each entry the change touches must fetch the package it names from a registry you already use, with a hash. A `package.json` may ask for plain versions only, and its lock file must change with it. Anything else waits, and so does every other kind of lock file. Let your checks install with `npm ci` or `pnpm install --frozen-lockfile`, which take nothing the lock file leaves out.
- Runs that a loop started.

These lists are long and still miss cases. When a rule is unsure, it holds. A held change stays in the thread. Read it there, then accept it yourself, or choose Try again after you fix what held it.

## The scanner

Name the project's own scanner for passwords, keys and what else must not go out under Scanner, or with `--scanner` from a terminal. It is one program by its full path. CrewKite asks it right before the push and gives it one argument, the path of a JSON file. `folder` in that file is where the files of the exact commit are, and the rest is like the file of a hook. This one asks gitleaks:

```sh
#!/bin/sh
exec gitleaks dir --no-banner "$(jq -r .folder "$1")"
```

- Exit status 0 passes. Any other holds the change for you, and so does no answer in ten minutes. Only that change waits, and the project goes on.
- A merge needs a pass on the commit that merges. After a repair or on a newer base the scanner reads the change again.
- CrewKite does not keep what the scanner prints, because that can hold the key it found. Run it yourself to see.
- The program runs as you and outside the sandbox, and the rules hold its fingerprint, as with a hook. It should only read the files, since a model wrote them.

A project can have no scanner. Its changes then go as far as a pull request and wait for you there, also under rules from before that let them merge. The gate, the pull request and the morning report say what the scanner came to, or that none is set up. [Proposed ADR 0108](adr/0108-a-scanner-reads-each-change-before-it-merges.md) records the decision.

## Your own hooks

A hook is a program of yours that CrewKite asks before a push, a merge or a deploy. Use one for what the rules cannot know, such as a freeze before a holiday or a ticket that has to exist. Name it by its full path under Your hooks, or with `--merge-hook` from a terminal.

CrewKite starts the program with one argument, the path of a JSON file. The file names the gate, the project, the repository, the commit and its base, up to 500 changed files, the pull request, whether this takes a merge back, and whether a night pass lets it land. This one keeps merges out of the weekend:

```sh
#!/bin/sh
# "$1" is the file. jq -r .commit "$1" prints the commit.
[ "$(date +%u)" -lt 6 ] || { echo "No merges on the weekend." >&2; exit 1; }
```

- Exit status 0 lets the change go on to the next rule. It approves nothing: every other rule still has to hold, and CrewKite reads GitHub again after the hook.
- Any other exit status holds the change for you. The last line the program printed is shown as the reason.
- No answer in two minutes holds it too.
- The program runs as you, outside the sandbox, with your home folder and search path. It gets no token of CrewKite or GitHub.
- It has to lie outside your projects and CrewKite's folder, where a model could change it, and no other account may be able to write to it.
- The rules hold the fingerprint of the file. When the file changes, every landing is held at that gate until you save the rules again. A file that your program starts or reads is not part of the fingerprint.

A way back at night asks the same hooks, so a merge hook that says no leaves a red base red until you look. Let it through when `takesBack` is true if you do not want that. Undo is your own click and asks none. [Proposed ADR 0097](adr/0097-my-own-programs-can-stop-a-landing.md) records the decision.

## At night

Landing goes on while you are [away](away.md), by the same rules. The [morning's report](away.md#what-i-read-when-i-am-back) lists each change by project, with where it went or why it waits. What the rules keep for you waits until you are back.

Your yes to merging lives in the controller. If the controller dies in the night, the yes is gone, and finished work is held until you confirm the rules. A night pass covers that. It is one yes for the time you are away.

Pick the projects on the Away page as you leave, or later that evening. If the rules or a loop change while you are choosing, you need to pick the changed item again. A system dialog shows where each project's changes can land and whether CrewKite can take them back. On a Mac with Touch ID, confirm with your finger after you read the list. [Proposed ADR 0093](adr/0093-one-pass-lets-changes-land-for-one-night.md) records the decision.

- It names projects, each with the exact rules you see as you give it. When the rules of a project change, the pass no longer covers that project.
- It can name loops. Their work may land, although the rules keep scheduled runs out. A loop you save again later that night is another loop to the pass, and its work waits.
- It ends at the time you set or when you are back, whichever comes first. A landing under way is then held at its next step, unless you confirmed the project's rules by day.
- For each project it says whether CrewKite may take a merge back that breaks the base. This is on when you pick a project, and you can clear it.
- When the controller dies and the app starts a new one, the app gives the pass back. Finished work that only waited for your yes then lands. A change that a restart cut off starts again up to three times.
- When you quit CrewKite or the computer restarts, the pass is gone. If the app crashes, its controller goes on with the pass, but nothing keeps the computer awake then.

The pass changes nothing else. The rules, the review, the checks, the limits, a pause and the line hold as they do by day.

A loop in a project that merges starts each run from the newest commit of the base, by day and at night, so it builds on what landed before it. Your own checkout is never moved. A run starts from your commit when you have work there that the base does not have, or when a file came in that a provider's client or Git would run. Pull once, and the loop moves on. [Proposed ADR 0104](adr/0104-a-loop-starts-from-the-newest-main.md) records the decision.

### When a merge breaks the base

A check that fails on the base after a merge, or a deploy that fails, pauses landing in the project. By day the red base then waits for you. At night the pass can let CrewKite take its merge back. [Proposed ADR 0094](adr/0094-take-a-bad-merge-back-at-night.md) records the decision. CrewKite does one step at a time and reads each on GitHub before the next:

1. It makes a commit that takes this one change out and keeps everything that merged since.
2. It pushes the commit to a branch of its own and opens a pull request that says what broke.
3. It merges the pull request once the checks GitHub requires pass there and the base has not moved.
4. It reads the checks on the base again. If a deploy had failed, it runs the workflow once more without the change.

The project stays paused, and the morning's report says what broke and how the way back ended. CrewKite leaves the base as it is, and says why, when:

- every check that failed had failed on the base before the merge too
- later changes touch the same lines
- someone pushed to the base, a check fails on the pull request, or GitHub's rules want a person's review
- the rules changed, you pressed Stop or Pause, or the minutes ran out

A pull request that is open by then stays open for you. If you come back while CrewKite is taking a change back, it finishes the work it started. After a controller restart it can still read what GitHub did. To go on, it needs the app to return the same night's pass before time runs out. If you closed the pull request, CrewKite leaves it closed.

## Limits

| Limit | Default | At the limit |
|-------|---------|--------------|
| Repairs | 2, also the most where changes merge. Up to 5 below that. | The landing is held. |
| Minutes | 60 | Held. The time after a merge counts on its own, and so does taking one back. Time the computer sleeps while a landing waits does not count. |
| Merges a day | 5 | Held. Start it again on the next day, which begins at midnight UTC. |
| Files | 40 | Held. |
| Lines added and removed | 1,000 | Held. |
| Usage kept | 20% | No repair starts on a provider with less than this left. |
| Spot check, one in | 0, which is none | Held right before the merge, although every gate let it through. |

Where changes merge by themselves, a change gets two fixes in all. Those its crew made before the landing count, on every part of a plan and in its closing review, and so does one for a conflict. A change that took more than two before it could land is held for you. The count starts again only when CrewKite saw new work: a finished turn of yours that changed a file, or a part of your plan that merged. A side question, a message to a reviewer, a turn that did not finish or one that changed nothing starts no new count. Neither does a turn whose files CrewKite could not compare before and after. If you start the landing by hand, that landing gets its own two.

A message you send in the thread ends a landing that runs. A side question does not, because it runs beside the thread and changes nothing.

One set of limits covers a landing and all its repairs. A repair that is still running when the time is up starts no landing of its own. A usage stop on the thread still applies to every repair. A repair never moves work to another account of the same provider.

### Spot checks

With changes that merge by themselves you see the ones a gate held, and none of the ones the gates should have held. A spot check shows you a share of those too. Set it to 10 and each change has a chance of one in ten to wait for you. 1 means every change, and 0 means none.

CrewKite draws after the last gate, right before the merge, so neither you nor a model knows earlier which change it will be. A picked change waits with its pull request open and all its checks done. Read it, then press Try again to merge it, or Keep out to leave it. More work in the thread does not free it. A change you start by hand is not drawn, because you had the chance to read it. What a repair wrote after that start is.

The draw is by chance each time. With one in ten, ten changes can go by with none picked, or with three. A commit that takes in a base that moved is drawn again, so on a busy base a little more than the share waits. A spot check holds changes at the levels that merge, it does not count toward three changes in a row, and the way back of a bad merge goes without one.

## Stop, pause and undo

- Stop landing, over the composer, ends the thread's landing and keeps the thread out until you choose Land this thread.
- Writing in the thread holds its landing. The next finished change starts a new one.
- Pause this project and Pause every project, in Settings, end what runs and land nothing until you resume.
- If a check fails on the base after a merge, or a deploy fails, landing pauses in that project. You resume it.
- If three changes in a row use up their repairs and still do not pass, landing pauses in that project too. A change that lands starts the count again. Landings you start by hand do not count.
- Landing also pauses in a project when its sandbox does not hold or a budget is spent. Other projects go on.

A budget counts as spent when it stops work and no other provider takes that work: the monthly budget of an API connection, the cap on all of them, the limit of a loop, or the usage the landing rules keep. A handoff that a thread allows still happens, and then nothing pauses. A message you send yourself into a spent API budget is refused and pauses nothing. A usage stop on one thread stops that thread alone.

The pause names its reason in Settings > Project > Landing and in `crewkite landing show`, and it outlives a restart. What runs in the project ends at its next step. Threads can still work, and what they finish waits. Resume tests the sandbox again first, and the pause stays while it does not hold.

Undo opens a pull request that reverts the merge. You merge it. It starts no deploy.

Stop is read again right before each write. A write that has already left this computer cannot be called back. If a merge was on its way, CrewKite records what GitHub did, counts it, and offers Undo. It still reads the checks on the base, and it starts no deploy.

## Who can loosen the rules

A model's shell and your own checks run as you, so they can call the same command line you do. Tighter rules, Stop and Pause work from anywhere at any time. Letting more through does not:

- Where changes may merge or deploy, only the CrewKite window can loosen the rules, start a landing or resume. The window marks each of these requests with a secret that it shares with its controller alone. The secret is in no file, and a terminal has none. If you started the controller yourself, no window has it either, and CrewKite asks you to quit and open the app. When a window finds a controller that it did not start, the Landing settings say so wherever changes may merge, because the program that started it may have given its own yes.
- Rules that let changes merge count once you confirm them in the window. CrewKite keeps that yes in the memory of the controller it started, for exactly those rules, and in no file. Tighter rules keep the yes, wherever they come from.
- At the lower levels a terminal can do it while no turn, check, preview or other command of a project runs. The window does not have to wait.

The rules themselves are in CrewKite's database, a file that every program of yours can write. A level written there, an older copy of the file put back, or rules saved through a controller that another program started let nothing merge, because the yes is missing. The app never keeps one of these requests to send again, so none can be planted among the ones it does keep. A pause holds while CrewKite runs, even if its row leaves the database.

I pay for this with one confirmation per project at each start. A program could change the rules before you confirm them, so read the ones the question lists.

## Rules from an organization

A security team can set the loosest rules a computer allows. You can make your own tighter, and never looser. The Landing settings and `crewkite landing show` list what the organization set, and a save that goes past it names the rule.

Three files make it work, in `/Library/Application Support/CrewKite` on macOS or `/etc/crewkite` on Linux:

| File | What it holds |
| --- | --- |
| `organization.json` | The rules. |
| `organization.sig` | An Ed25519 signature over the exact bytes of that file. |
| `organization.pub` | The public key of the people who sign. |

```json
{
  "version": 1,
  "organization": "Acme Security",
  "landing": {
    "level": "merge",
    "repositories": ["acme/*"],
    "hold": ["src/auth", "infra"],
    "dependencies": "known",
    "nightPass": false,
    "limits": { "perDay": 10, "spotCheck": 20 }
  }
}
```

With OpenSSL 3 the team makes a key once and signs each version of the rules:

```sh
openssl genpkey -algorithm ed25519 -out key.pem
openssl pkey -in key.pem -pubout -out organization.pub
openssl pkeyutl -sign -rawin -inkey key.pem -in organization.json -out organization.sig
```

`key.pem` stays with the team. The three other files go to each computer, the way the company installs any system file.

| Rule | What it does |
| --- | --- |
| `level` | The furthest level: `off`, `branch`, `pull-request`, `merge` or `deploy`. |
| `repositories` | Where changes may leave the computer to, as `acme/shop` or `acme/*`. Another host than github.com goes in front. |
| `hold` | Paths that wait for the person, on top of their own. |
| `sites` | The sites the checks may reach. |
| `reviewer`, `tests`, `dependencies`, `scheduled` | The loosest choice, in the words `crewkite landing set` takes, with `true` or `false` for `scheduled`. |
| `nightPass` | `false` lets nothing merge under a night pass. |
| `limits` | `repairs`, `minutes`, `perDay`, `files` and `lines` at most, `usageLeft` at least, and `spotCheck` as the smallest share. |
| `hooks` | A `push`, `merge` or `deploy` program with its `path` and `sha256`, asked before the person's own hook. |

A rule that is left out limits nothing. CrewKite reads the files again at each step of a landing:

- Every file, their folder and each folder above it has to belong to the administrator, with no write access for anyone else. A link counts as a mistake.
- If one of the three files is missing, the signature does not fit, or the rules hold a name this version of CrewKite does not know, nothing lands on that computer. The settings say why. So the team tries a new version on one computer first, and updates CrewKite before it uses a new rule.
- When new rules change what your own come to, a landing under way is held, and rules that merge need your yes again.
- The record of each landing names the organization and the fingerprint of its rules.

This holds back models, scripts and mistakes. A person who is an administrator of the computer can replace the files, and one who is not can still merge with `gh` or a copy of CrewKite they changed. For a rule that has to hold against people, use branch protection on GitHub. [Proposed ADR 0102](adr/0102-an-organization-signs-the-loosest-rules.md) records the decision.

### The record in the organization's log

Next to `landing` the rules can name a log of the organization:

```json
"log": { "url": "https://logs.acme.example/crewkite", "required": true }
```

CrewKite then posts every new line of [the record](#the-record) there, for every project on the computer. The settings show the host to the person, and say when lines have not arrived.

- A post is a JSON list of up to 50 lines, in order. Each entry names the computer, the account on it, the project, the landing with the title of its thread, and holds the line as it stands in the record: the time, the state, the words, the evidence, its fingerprint and the one of the line before. It holds no source code and no messages.
- Any answer from 200 to 299 counts as received. After any other answer, or none in ten seconds, CrewKite tries again, first after 30 seconds and later every 15 minutes, and after a restart too. So a line can arrive twice. Its `hash` tells.
- The `previous` of a line is the `hash` of the line before it in that project. If one never arrives, the chain in the log shows the gap.
- With `required` set to `true`, a merge waits until every line so far has arrived. The line that says the merge goes out follows right behind it. If that takes longer than the landing's minutes, the change waits for the person. Taking back a merge that broke the base does not wait.
- The address is https, or http to a collector on the same computer. CrewKite sends no key, because every account on the computer can read the rules. If your log needs one, let a collector on the computer add it.
- Lines from before the rules named the log stay on the computer.

[Proposed ADR 0103](adr/0103-the-record-goes-to-the-organizations-log.md) records the decision.

## The assembly line

The Assembly line page shows every change of the projects where Landing is on, and the station it stands at. The rail lists the page once a project has a line, with the number of changes that wait for you.

| Station | What happens there |
| --- | --- |
| Build | A model writes the change in its own copy of the project. |
| Review | The reviewer of the crew reads the change and counts what it finds. |
| Fix | What a review or a check found is fixed. |
| Checks | The rules, the security station and the checks of the project hold the change or let it on. |
| Queue | The pull request is open and waits for its turn. |
| Merge | It is its turn. It merges once the checks on GitHub pass. |
| Watch | The checks on the base run again with the change in it. |
| Deploy | The workflow named in the rules runs on the merge. |

A line ends where the level ends, so one that merges has no deploy station. A change that waits for you comes first, with the reason.

Above the stations are the numbers for the last day, 7 days or 30 days: the changes in and out, right the first time, repaired, taken back and held, the time per change, and the tokens and API cost the clients reported. Right the first time means landed with no fix and held by no gate, of all changes that came to an end. A change that was picked for a spot check and merged as it was still counts as right the first time, and one you have yet to read has not come to an end. Point at a number to read what it counts. The page reads all of it from the threads and the record below, and writes nothing. [Proposed ADR 0100](adr/0100-the-assembly-line-is-read-from-the-records.md) has the reasons.

## The record

Settings > Project > Landing lists the last landings with every step, the commit, the pull request and the reason a change was held. `crewkite landing log <project-id>` prints the same. The record outlives the thread and goes when you remove the project. The webhook posts an event when a change lands and when one is held.

Lines also keep the evidence for a change, each at the step where it was true:

- a fingerprint of the messages that asked for it, and the loop and its version when a loop did, with the GitHub issue it took and who labelled it
- the rules by their fingerprint, those of an organization by theirs, and the yes that let it merge: yours in the window, or the night pass and its end
- the base commit, the models that wrote the change with their turns, and the review with its model and turn
- the commit, the checks that passed on it, and the sites their sandbox reached
- what the scanner said, with the tree it read and the fingerprint of the program
- your hooks that let it go on, by the fingerprint of each file
- the pull request, the merge commit and the deploy run

Each line carries the fingerprint of the line before it in the project, so the record is one chain. The text of a pull request that CrewKite opens names the newest line at that moment, and GitHub keeps that copy. Check the record on the same page, or `crewkite landing check <project-id>`, reads every line again. It tells you where the chain broke. If the chain holds, it checks the pull requests of up to ten landings, newest start first. [Proposed ADR 0096](adr/0096-each-line-of-the-record-carries-the-one-before-it.md) records the decision.

A program that runs as you could write the whole chain again. The pull requests would then name lines the record does not hold. With your GitHub sign-in it could edit those texts too, and GitHub shows that a text was edited. Lines written after the last pull request can be cut off unseen until the next one.

## What it does not protect against

- A bad change in ordinary code, inside the paths you allowed, that passes your checks and gets past the review. Your checks decide how often that happens.
- Code that fools its own check. A required check on GitHub runs the workflow and the scripts you reviewed, and those run the change's code. CrewKite holds the plain ways to end a check early. It cannot know every one. A job that tests from outside the changed code, such as one that calls a running build, is harder to fool.
- A hole in the sandbox the checks run in. It rests on macOS or Linux and on a young open source runtime. A program in it can still read files outside your home folder and other drives, such as those in `/tmp`, and on macOS it can call servers that run on this computer.
- What unread code does when you or a model run it some other way, such as in a preview or in a client's own shell. Only the project's checks are held in the sandbox by day.
- A program that runs as you and wants more than CrewKite's own switches. It can merge with `gh`, send CrewKite the ordinary merge that your click sends, read the app's memory, click in its window, start the app again with a debugger, change CrewKite's files, or start a controller of its own and merge through that one while it runs. The window's yes stops a script that calls CrewKite or edits its database to switch merging on. It is no sandbox.
- The same program while merging is on. The records a landing works from are in the database: the review, the checks that passed here, the merges counted today and the threads you kept out. Whoever writes there can forge them and bring a change past the gates on this computer. The check that GitHub requires runs on GitHub and still has to pass.
- A change to the database that loosens a level below merge. The most it can reach is an open pull request.
- A model that runs `git push` or `gh` itself. A coding client with a shell runs as you, and under Allow all the Anthropic client has no sandbox. Branch protection on GitHub is the boundary that holds there. Keep Allow all off in projects that merge on their own.
- A script name that is put together while a check runs, or that sits in a language CrewKite does not follow. Add such files under Waits for you.
- A tool of the project that is not called by its path or as a package of `package.json`. CrewKite does not follow a program that `pyproject.toml` declares, or one that `cargo run -p` or `cargo run --bin` picks. It does not follow a name that another settings file maps to a file, such as `paths` in a `tsconfig.json`. Add the tool's folder under Waits for you.
- Ordinary source that a check program imports. CrewKite holds the programs and the settings files, and the files those name to run or to load. Past that is the code the checks are there to judge, so holding it would hold most changes. The same goes for what a `conftest.py` imports, and for the other files of a tool package behind its programs and entry points. If a helper of your tests or a tool of yours sits in a source folder, add it under Waits for you.
- Text that misleads the reviewer. That is why a clean review is needed and never enough.
