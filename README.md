<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/crewkite-wordmark-inverse.svg">
    <img src="docs/images/crewkite-wordmark.svg" alt="CrewKite" width="320" height="114">
  </picture>
</h1>

<p align="center">
  A desktop workspace and CLI for developers who use several AI coding subscriptions on the same repository.<br>
  CrewKite runs each provider's own client on your computer and keeps the work in one thread.
</p>

<p align="center">
  <a href="https://github.com/rjk6831/crewkite/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/rjk6831/crewkite?label=release&color=4850a8"></a>
  <a href="#install"><img alt="macOS on Apple silicon" src="https://img.shields.io/badge/macOS-Apple%20silicon-40b0a8"></a>
  <a href="#install"><img alt="Linux preview" src="https://img.shields.io/badge/Linux-preview-e0b860"></a>
  <a href="LICENSE"><img alt="Apache License 2.0" src="https://img.shields.io/badge/license-Apache%202.0-e87860"></a>
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#features">Features</a> ·
  <a href="#providers">Providers</a> ·
  <a href="#billing-and-your-data">Billing and your data</a> ·
  <a href="#current-limits">Current limits</a> ·
  <a href="#documentation">Documentation</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/handoff-thread-dark.png">
  <img alt="The CrewKite window during a crew run on its own repository. A line in the thread reads: Slice 1 continued on Google from Anthropic. Reason: the stop for Anthropic at 1% left. Gemini is working as the fixer. The rail on the left has six gauges for Google, Grok, two OpenAI accounts and two Anthropic accounts, and a row for Local." src="docs/images/handoff-thread-light.png">
</picture>

<p align="center"><sub>CrewKite 1.1.0 at work on its own Windows port. Anthropic reached a stop set at 1 percent left, and Google took over the first part of the plan. The other screenshots use sample data.</sub></p>

Each coding client keeps its own conversation and its own usage meter. When one reaches its limit halfway through a task, you open another, explain the project again and paste in the diff. CrewKite holds the messages and the edited files itself, so the next provider continues the same thread on the same working copy.

It drives Antigravity CLI, Grok Build, Codex and Claude Code under your own sign-ins, and LM Studio for models on your own hardware. CrewKite has no account, sends no telemetry and hosts nothing.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/thread-flow-dark.svg">
  <img alt="A thread copies the committed files of your repository. OpenAI edits the copy and reaches its limit, then Anthropic continues in the same copy and Google reviews the change. You read the diff, and Accept creates a new local branch." src="docs/images/thread-flow-light.svg">
</picture>

A thread is one conversation about one project. Its first turn copies your committed files into a separate folder, and every provider works there. When you accept the result, CrewKite writes a new local branch. Your checkout stays as it was.

A provider cannot open another provider's session. On a switch it gets a brief of up to 96 KiB with your messages, the earlier answers, the list of changed files and the patches that fit. Anything that does not fit stays in the thread, where cloud providers can read it through [read-only tools](docs/providers.md#thread-tools). [Sessions](docs/providers.md#sessions) covers what carries over and when a session restarts.

## Features

### Keep working when a limit hits

When a provider stops a turn at its limit, the thread offers the others with what each has left. You can also pick another provider's model at any time and send your next message.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/handoff-card-dark.png">
  <img alt="A thread on sample data after OpenAI reached its five-hour limit. It offers Continue on Google, Continue on Anthropic, Continue on Local and Start at reset." src="docs/images/handoff-card-light.png">
</picture>

To have CrewKite make the move, turn on automatic handoff and choose how it picks the next provider.

| Handoff order | Where the thread goes |
|--------------|-----------------------|
| Most allowance left | The provider with the highest percent left on its tightest window |
| Resets soonest | The provider whose allowance resets first, while it has any left |
| Even spend | The provider with the most percent left per hour until its reset |
| Local first | Local while it is connected, then the Even spend order |

A line under the setting names the providers that come next, with what each had left at its last reading. Automatic handoff never picks your second account at the same provider or a paid API connection. [Usage and routing](docs/routing.md) has the full rules.

### See what each account has left

The rail shows the percent left on each subscription and names the window closest to its limit: five hours, a week or one model. Hover a row for every window and its reset time. A reading CrewKite could not get shows as unknown. With Google, Grok, two OpenAI accounts and two Anthropic accounts connected you see six gauges. Local has no limit to measure. Its line shows the loaded model and its context window on a full bar that ends in ∞, and a light runs around that sign while Local works.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/rail-dark.png">
  <img alt="The rail on sample data. Percentages show what is left. Google has 70 percent of its five-hour window and Grok 55 percent of its week. The first OpenAI and Anthropic accounts show five-hour windows and the second accounts show weekly ones. The Local line reads Qwen3 14B, 32k, in the middle of a full gold bar that ends in an infinity sign." src="docs/images/rail-light.png" width="330">
</picture>

A usage stop acts before the limit does. Set a percent for a provider and choose whether the thread pauses, hands off or stops there. The turn already running finishes, so a thread can go one turn past your line. A crew role with no stop of its own names the thread's stop it runs under.

### Use two accounts at one provider

OpenAI and Anthropic can each hold a second subscription, in Preview. Set 1 is your first sign-in at each provider and set 2 is the second. A new thread starts on one set, and automatic handoff stays inside it.

Once a thread has used a provider, it keeps that provider's account. You can still move it by hand to a different provider in the other set, such as from OpenAI in set 1 to Anthropic in set 2. To use the same provider's other account, start a new thread. It begins without the first thread's history.

A plan splits a change into slices, and you can put each slice on either set before you run it. Two slices can then use both of your OpenAI accounts side by side. A slice keeps its set to the end. It can hand off to another provider in that set, and it never moves to the same provider's other account.

When a provider reaches its limit in the middle of a step, the next provider in the set finishes the step in the same copy, unfinished edits included. The other slices keep running. This needs automatic handoff on. With it off, or with no provider left, the plan stops and you run that slice again from the plan card. I have tested this with scripted limits only. [A limit in the middle of a plan step](docs/crew-and-permissions.md#a-limit-in-the-middle-of-a-plan-step) has the rules.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/plan-sets-dark.png">
  <img alt="A plan card on sample data with four slices. The first slice runs on OpenAI in set 2, the second on Anthropic in set 1, the third on OpenAI in set 1 and the fourth on Google." src="docs/images/plan-sets-light.png">
</picture>

<p align="center"><sub>A plan card on sample data, before Run plan.</sub></p>

When every provider in a thread's set has reached its limit, the thread pauses. You can wait for a reset or choose a provider by hand. I have tested this pause with scripted limits only.

CrewKite does not offer the same provider's second account at a limit. OpenAI's terms bar getting around rate limits, and I read that switch as doing so. [Account sets](docs/routing.md#account-sets) has the rules.

### Split a large change across a crew

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/crew-run-dark.svg">
  <img alt="An orchestrator proposes up to 8 slices. The controller checks the plan and picks a builder for each one. Each slice is built, checked, reviewed and fixed in its own copy. The slices merge, the checks run again, a reviewer and a challenger read the merged change, and you choose Accept." src="docs/images/crew-run-light.svg">
</picture>

A crew gives each step of the work to a role: orchestrator, builder, reviewer, fixer and challenger. You pick the model and effort for each one, or leave it on automatic. The controller is CrewKite's own code. It checks the orchestrator's plan, assigns the slices and runs one turn per provider at a time.

Every review spends a turn, and even a clean plan costs one more read of the whole diff. For a small change, use the Solo crew, which is one builder. Flight mode sets how far a crew goes before it comes back to you.

| Flight mode | After your message | Asks you about |
|-------------|--------------------|----------------|
| Manual | Nothing runs until you say so | Whatever your permission policy asks |
| Balanced | Checks, review, up to two fixes and a challenge | Commands outside a read-only set, network access, deletes and work outside the copy |
| Glide | The same steps, started without waiting for you | Only what your permission policy leaves open |

On a thread set to Allow all, a Google or Grok review can read the project's `node_modules` without asking. A package folder can hold a secret, and a review that reads it sends it to that provider. I have tested this with scripted clients only.

[Crew and permissions](docs/crew-and-permissions.md) lists what each combination answers on its own.

### Review a change

Changes shows the diff against the commit the thread started from. Accept or discard each hunk, then choose Accept to branch. The project checks you turned on run on exactly what will be committed, and a failed check refuses the branch. From the same tab you can push, open a pull request and follow its CI.

A thread needs disk space for its copy: the size of the repository plus 1 GB free, or less when the disk can clone files.

### Save how a project runs

Five words name the parts of a project's setup. Settings > Project > Harness shows all five in one place.

| Part | What it is |
|------|------------|
| Context | Project notes for every turn. Turns that write also get your writing rules and the project's design system |
| Hooks | Project checks that run after each writing turn and again at Accept |
| Loops | Runs that start on a schedule or when an allowance resets, inside the limits you set |
| Graphs | Who runs each step of a plan, with the state of each step as it runs |
| Results | A record of each plan step on this computer: what ran, what it used and what became of the change |

A recipe saves a graph with its hooks and its loop as one JSON file in the project. A [long run](docs/preview.md#run-a-feature-loop) works through up to 24 features, each in its own copy, and leaves each Accept to you by default.

### Leave threads running

Open Away in the sidebar, set the time you are back, at most 24 hours ahead, and choose Leave. Until then threads and loops keep running. A question your permissions leave open is refused at once, because one question at eleven at night used to hold a thread until morning. The model hears why and goes on without that step.

The computer stays awake while a thread runs or a loop is due, and the app starts its controller again after a crash. Closing a laptop's lid still puts most computers to sleep. Leaving gives a thread no new permissions. In [1.1.4](docs/releases.md#version-114), you still accept, push and merge each change.

### Try the 1.4.0 candidate

The candidate includes the work I planned for 1.2 and 1.3. It changes the database. [Back up the folders your build uses](docs/preview.md#upgrade-from-114) before trying it. The [public packages](#install) are still at 1.1.4.

A loop can take its next item from a committed checklist or a GitHub issue with a label you choose. The [Assembly line](docs/landing.md#the-assembly-line) shows where each change stopped and why. To read a share of the changes yourself, set a [spot check](docs/landing.md#spot-checks).

In Settings > Project > [Landing](docs/landing.md), choose where a finished change stops. Start with a local branch or a pull request. An automatic merge also needs a scanner, an independent review and at least one check required on the base branch. Landing starts off. The tests use a simulated GitHub.

A [night pass](docs/landing.md#at-night) keeps the approval for the projects and rules you pick if the controller restarts while the app stays open. You decide whether CrewKite can take back a merge that breaks the base. The project stays paused for you either way.

Turn on [Captain](docs/adr/0088-captain-answers-from-a-board-and-waits-for-a-click.md) in Settings > App to see which threads need you across projects. The board uses the records on your computer. Captain includes new projects unless you turn them off. Asking a question sends a [brief](docs/preview.md) to the provider you pick. A Local server can be on another computer on your network. Every suggested action waits for your click.

#### New turns while away in 1.4.0

| Provider | While you are away |
|----------|--------------------|
| OpenAI | Edits files, and runs commands you allow inside its client's own sandbox, with no network |
| Anthropic and Local | Edit files and run commands you allow in CrewKite's sandbox |
| Google | Edits files. Allowed commands run in CrewKite's sandbox. This needs `agy` 1.6.4 or later. The fallback client that Connect installs cannot take turns while you are away. |
| Grok | Edits files under CrewKite's rules with Grok Build 1.0.60 or later. It runs no commands yet. |

I tested both clients at night with a simulated model. [Some settings](docs/away.md#google-and-grok-under-rules-of-crewkite) can still keep a client from starting. A Google API connection does not use the client.

The project's checks run in CrewKite's sandbox too. Your site list limits which external sites those checks and commands can reach. On macOS they can also reach local services. The provider clients themselves run outside the sandbox.

On Linux, install Bubblewrap, `socat` and `ripgrep` before using the sandbox. The [Linux setup notes](docs/preview.md#installed-packages) cover the extra step on Ubuntu.

If you leave without CrewKite's sandbox, Anthropic, Google and Local run no commands. Checks run as they do by day. In projects with Landing on, checks stay in the sandbox even then. [Leaving threads running](docs/away.md) covers the limits.

### Use a local model

Local connects to LM Studio on your computer and costs nothing beyond your hardware. In a crew it takes a slice only when the slice fits the context window of the loaded model. Ollama, llama.cpp and other servers with an OpenAI-compatible API connect too. I have tested those against scripted servers only. [Local models](docs/local-models.md) covers setup and small context windows.

### Work from a terminal

The CLI talks to the same controller as the desktop, so a thread started in one shows in the other. Keep the desktop open while you use it.

| Command | What it does |
|---------|--------------|
| `crewkite` | Opens the interactive mode |
| `crewkite -p "Why can the total go negative?"` | Prints one reply and exits |
| `crewkite thread list --json` | Lists threads for a script |

On Linux the package puts `crewkite` on your PATH. On macOS it is at `/Applications/CrewKite.app/Contents/Resources/bin/crewkite`. The [CLI guide](apps/cli/README.md) lists every command and key.

## Changes in 1.1.4

If a feature check fails, the plan card keeps the failure. If the check ran but CrewKite could not verify the final files, the card says unverified. [Retry the slice in its thread](docs/preview.md#run-a-feature-loop). When the checks pass, review the candidate. Resume the loop when you are ready.

When I stop a command on a busy computer, the program can finish before CrewKite reads the last of its output. CrewKite checks for that end before reporting that it cannot confirm the stop.

### Project settings and Away in 1.1.4

A project's own settings can start a server on your computer. Before the OpenAI client uses that server or the Google client runs the project's hooks, CrewKite shows you the files and asks. Code those files call can change without another question.

Allow once covers the current turn. Allow for this thread lasts across restarts. Allow for this project covers the same files on the same provider and sign-in across all the project's threads, including new ones, for up to 30 days. It also covers threads where you chose Deny for these files. A saved answer covers only the file versions you approved. If you restore them, the answer can apply again. Changing the sign-in clears it. Choose Ask each time again in any thread of the project to clear the project answer.

When you turn on [Away](docs/away.md), a turn already running keeps its rules. On new turns, OpenAI leaves the project's servers, command rules and sandbox settings off. The Google client waits on projects with their own hooks, servers or plugins, even after a daytime approval. A Google API connection can still answer. On eligible turns the Google and Grok clients can edit files. In 1.1.4 neither runs commands.

## New in 1.1.2

| Change | What to know |
|--------|--------------|
| [Away](#leave-threads-running) | Threads and loops keep running until the time you set. Finished work waits for your Accept |
| Recovery after a crash | The app starts its controller again. While you are away, replies, crews and plans it cut off go on from the last finished step, three times each at most |
| Grok gets its instructions | Its role, the review criteria, your writing rules, your project notes and the paths of attached files |
| Grok keeps its conversation | A thread no longer starts over when you pick another Grok model |
| Security fixes | The [changelog](CHANGELOG.md) describes them. I recommend this update to everyone |

> [!NOTE]
> In 1.1.2, Google and Grok took no turns while you were away. CrewKite ignored a project's own `.codex` settings and kept its `AGENTS.md`. The Google client waited on projects with their own hooks, servers or plugins.

## New in 1.1.1

| Change | What to know |
|--------|--------------|
| [A plan keeps going at a limit](#use-two-accounts-at-one-provider) | The next provider in the set finishes the step, with automatic handoff on |
| Local names its model | The rail shows the loaded model and its context window |
| Clearer settings | Usage stops show what is in force, and Handoff order was called Handoff mode |
| Reviews read installed packages | Google and Grok only, on a thread set to Allow all |
| Accept checks the branch first | It refuses to move an accepted branch while you have it checked out, and names the folder |
| Messages are kept | A refused or failed message goes back into the composer and its saved draft |

## New in 1.1.0

| Change | What to know |
|--------|--------------|
| [Second accounts](#use-two-accounts-at-one-provider), in Preview | Each has its own sign-in, usage and credit switch |
| Two accounts per rail row | The rail holds six gauges, with Local on a row below them. With more than two accounts in a row, the ones running a turn show first |
| [API budgets](docs/providers.md#api-budgets) | Set a monthly limit per API connection and one cap across them all. At the limit the next turn is refused. A turn already running finishes and can pass it |
| [Grok Build](docs/providers.md#grok-build) | Off until you enable it in Settings. The weekly balance comes from a client method xAI does not document, so it can go missing |
| Review of the merged plan | A reviewer reads the whole change after the slices merge. Findings get one repair, and that repair has no second review |
| Persistent effort on OpenAI | Shows in the effort menu when your account and model offer it |
| Google setup | Connect is the only step. The risk checkbox is gone, because Google's terms allow a third-party interface to its unmodified agent. Google has not approved CrewKite |
| [Google project key](docs/providers.md#google-api-connection) | Text replies on macOS from a free or paid Google API project, with the key in Keychain. My live check so far is on a free project |

The [changelog](CHANGELOG.md) lists every change.

## Install

Check the version on the release page. If you have [1.1.2](https://github.com/rjk6831/crewkite/releases/tag/v1.1.2), the [limits for that version](#new-in-112) still apply.

Download the package for your computer and `SHA256SUMS` from the [latest release](https://github.com/rjk6831/crewkite/releases/latest).

| Platform | Package | Signing |
|----------|---------|---------|
| macOS on Apple silicon | [CrewKite-macOS-arm64.dmg](https://github.com/rjk6831/crewkite/releases/latest/download/CrewKite-macOS-arm64.dmg) | Developer ID, notarized |
| Ubuntu and Debian, x64 | [crewkite_amd64.deb](https://github.com/rjk6831/crewkite/releases/latest/download/crewkite_amd64.deb) | Unsigned preview |
| Ubuntu and Debian, arm64 | [crewkite_arm64.deb](https://github.com/rjk6831/crewkite/releases/latest/download/crewkite_arm64.deb) | Unsigned preview |
| Fedora, x64 | [crewkite.x86_64.rpm](https://github.com/rjk6831/crewkite/releases/latest/download/crewkite.x86_64.rpm) | Unsigned preview |
| Fedora, arm64 | [crewkite.aarch64.rpm](https://github.com/rjk6831/crewkite/releases/latest/download/crewkite.aarch64.rpm) | Unsigned preview |

Compute the checksum of your download and compare it with its line in `SHA256SUMS`.

On macOS, check the DMG, then open it and drag CrewKite to Applications:

```sh
shasum -a 256 CrewKite-macOS-arm64.dmg
```

On Ubuntu or Debian:

```sh
sha256sum crewkite_amd64.deb
sudo apt install ./crewkite_amd64.deb
```

On Fedora:

```sh
sha256sum crewkite.x86_64.rpm
sudo dnf install ./crewkite.x86_64.rpm
```

> [!IMPORTANT]
> If you are upgrading from 1.1.2 or earlier, quit the app and controller and [back up your CrewKite home](docs/preview.md#upgrade-from-112). Older versions cannot open the upgraded database. To go back, use a separate copy of the backup. It will have only the work you did before the upgrade. [Upgrading from 1.0.0](docs/preview.md#upgrade-from-100)

CrewKite checks for a newer release once a day and links to its download page. You install updates yourself. The [preview guide](docs/preview.md#uninstall) covers uninstalling and where your data lives.

<details>
<summary>Run from source</summary>

1. Install Node 24.22.0 and pnpm 12.11.2.
2. Run `pnpm install`, then `pnpm desktop:install` to download the Electron binary.
3. Run `pnpm demo` to explore the sample project and its scripted tasks without an account. A chat thread needs a connected provider.
4. Before you run `pnpm desktop` to use your own clients, [back up your source data](docs/preview.md#upgrade-from-114). By default it uses `~/.crewkite` and `~/.crewkite-desktop`. The installed app keeps its data elsewhere.

[Contributing](CONTRIBUTING.md) covers the checks and the commit rules.

</details>

### Your first thread

You need a local Git repository with at least one commit.

1. Open Settings > App > Providers and press Connect on one provider. Later launches reconnect it for you.
2. Choose Add project in the rail and select the root of the repository.
3. Choose New thread, pick a model and ask about the project.
4. Ask for a change. Each edit and command asks first: Allow once, Allow for this thread or Deny.
5. Open Changes, read the diff and choose Accept to branch.

The [preview walkthrough](docs/preview.md#walkthrough) goes through every screen.

## Providers

| Provider | Client | How you sign in | macOS | Linux |
|----------|--------|-----------------|-------|-------|
| Google | Antigravity CLI | Personal Google account, in the browser | Yes | No |
| Grok | Grok Build | xAI account, with `grok login` | Yes, once you enable it | Preview, not yet run live |
| OpenAI | Codex | ChatGPT account, in the client's browser flow | Yes | Preview |
| Anthropic | Claude Code | Claude subscription, with `claude auth login` | Yes | Preview |
| Local | LM Studio | None, unless your server asks for a token | Yes | Preview, without a token |

Each provider works on whatever plan it allows, and its limits and terms apply to you. [Provider routes](docs/providers.md) lists the tested client versions, setup and known gaps. [Terms](docs/terms.md) says how I read each provider's rules and when I last read them.

<details>
<summary>What each plan includes, as of 31 October 2026</summary>

| Provider | Plans |
|----------|-------|
| Google | Accounts without a paid plan get a quota that refreshes weekly. Google AI Pro refreshes every five hours until a weekly limit, and Google AI Ultra has the highest quota. Limits follow available capacity. |
| OpenAI | OpenAI says its coding client is included in Free, Go, Plus, Pro, Business, Edu and Enterprise. Usage limits depend on the plan, the model and the task. |
| Anthropic | The coding client is included in Pro, Max, Team and Enterprise and left out of Free. Pro and Max have a five-hour limit and a weekly limit that the Anthropic chat app shares. On 6 November 2026 Anthropic removed the five-hour limit from Ultra (formerly Max 20x). Its weekly limit still applies, and its row shows the weekly window and the model's own weekly window. |
| Local | LM Studio is free to use at home and at work. Speed and context follow your hardware. |

</details>

<details>
<summary>Anthropic shows signed out</summary>

The card reads signed out when Claude Code reports that its sign-in has expired. Run `claude auth login` in a terminal, choose your Claude subscription account, then press Connect on the Anthropic card in Settings > App > Providers.

</details>

## Billing and your data

- Subscription sign-ins stay with each provider's client. CrewKite never reads a client's credential files.
- A subscription turn stops before it sends when the OpenAI or Anthropic client reports an API key, because a key bills per token.
- API billing runs only through a connection you add and assign to a thread or a crew role. CrewKite never falls back to it.
- Credit spending is a switch on each account, off until you turn it on.
- Two paid accounts at one provider are your own risk under that provider's terms. [Terms](docs/terms.md#what-crewkite-never-does) says what I checked and when.
- CrewKite treats a free and a paid Google API project the same, because it cannot see the billing tier. Privacy and data use follow the provider's own policy for your plan or API tier. Those policies differ and change, so check yours.
- Threads, files and results stay on your computer. A turn sends its message and project context to the provider you picked.
- CrewKite saves a Google project key in the Mac Keychain when you add one, and a Local token when you turn on Remember.

I built CrewKite to work inside each provider's terms, and it leaves out features I read as breaking them. Terms and usage guidelines are broad, and providers change them often. Roots No Limits LLC does its best to keep CrewKite within them. It can't guarantee that CrewKite always is, or how a provider will apply its terms to your account. Read the current version for your own account and plan before you connect it. [Terms](docs/terms.md) has my reading of each provider and the date.

## Design decisions

Each of these choices costs something. The [decision records](docs/adr/README.md) have the full reasoning.

| I chose to | Because | It costs |
|------------|---------|----------|
| [Run official clients](docs/adr/0005-official-clients-on-user-subscriptions.md) | Your plan and sign-in stay between you and the provider | A client update can break a route until I qualify it again |
| [Keep authority in code](docs/adr/0002-authority-in-deterministic-code.md) | A model should not approve its own edits or raise its own limits | You answer more questions until you set a permission policy |
| [Write in copies](docs/adr/0008-isolated-writers-local-branch-acceptance.md) | One bad attempt cannot damage your checkout or another thread | Each thread takes disk space, and slices need a combined check after they merge |
| [Leave unknown usage unknown](docs/adr/0006-route-by-allowance-and-reset-windows.md) | A guessed gauge sends work to an account that has nothing left | A usage stop pauses the thread when a reading is missing |
| [Recover from saved facts](docs/adr/0007-recover-from-durable-facts.md) | A provider that hits a limit may never write a summary | A handoff waits until the old provider is proven stopped |

The Windows port uses job objects to stop a client and its children, a named pipe for the controller and file access checks on Windows. I have tested an unsigned x64 installer on a previous build. Windows has no CrewKite sandbox yet. There is no public Windows download for this candidate.

## Current limits

- The [benchmark](docs/bench.md) has no live results yet, so I make no claim about speed, cost or quality gains.
- Local has not finished my multi-file coding task repeatably with the 20B model I tested at 8K context.
- Second accounts stay in Preview until I finish the [live checks](docs/live-acceptance.md). Anthropic API key isolation and the Linux sign-in checks are still open.
- An Anthropic API sign-in could sign out your Anthropic subscriptions on the same computer. CrewKite guards against it, and I have not tested that guard on the real client.
- While you are away, Grok runs no commands. The sandbox needs macOS or Linux, and Windows has none yet.
- Linux is a preview. Google, task writers, formatting and verification run on macOS only.
- Windows and Intel Macs have no package. WSL2 is untested.

## Roadmap

This list is in rough order. The [roadmap](docs/roadmap.md) has the detail.

- Finish testing the Windows port before offering a download
- Live checks for Grok on macOS and Linux, and for Google API on a paid project, which 1.1.0 already supports
- Verify [Landing](docs/landing.md) on GitHub through a merge and a deploy, and check Captain on live projects before recommending either for daily work
- Google on Linux
- Large repository work off the controller's main thread, and per-hunk review for large files
- Project notes fetched when a model needs them, and routing that weighs context size beside allowance
- Published benchmark results: tokens, time and checks passed for each provider on the same tasks

## Why I built it

I build products for underserved niche markets, and I start each one by talking with the people who have the problem. Along the way I kept running into problems in my own workflow that no tool solved.

I work across several AI subscriptions and a local model because each one is strongest at something different. Using them together on one repository meant separate apps and terminals, a usage meter in each, and handoffs I wrote by hand. Each new agent reread the whole context, and the style of the work drifted with every switch.

CrewKite is the controller I wanted: every provider in one thread, held to how I want my work done. Its review methods draw on open-source projects like multi, ADHD and Ponytail, [credited in the docs](docs/credits.md), so you get those ideas without having to find them first.

CrewKite is free and open source. Other people's open-source work has helped me a great deal, and this is my turn to give back. What I want most is your feedback. My best product decisions have come from real people telling me what they need. Try it, and [tell me where it falls short](https://github.com/rjk6831/crewkite/issues).

Raymond J. Kraft

## Documentation

| Topic | Pages |
|-------|-------|
| Using CrewKite | [Preview walkthrough](docs/preview.md) · [CLI guide](apps/cli/README.md) · [Local models](docs/local-models.md) · [Uninstall](docs/preview.md#uninstall) |
| Accounts and usage | [Provider routes](docs/providers.md) · [Usage and routing](docs/routing.md) · [Terms](docs/terms.md) |
| Crews and recovery | [Crew and permissions](docs/crew-and-permissions.md) · [Leaving threads running](docs/away.md) · [Landing](docs/landing.md) · [Continuity and recovery](docs/continuity.md) |
| How it is built | [Architecture](docs/architecture.md) · [Decision records](docs/adr/README.md) · [Testing approach](docs/testing.md) · [Design history](docs/history.md) |
| Releases | [Changelog](CHANGELOG.md) · [Release ledger](docs/releases.md) · [Roadmap](docs/roadmap.md) |

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) before you open a pull request. Report a vulnerability through [SECURITY.md](SECURITY.md), never in a public issue.

## License

CrewKite is licensed under the [Apache License 2.0](LICENSE). [Credits and notices](docs/credits.md) records the pinned sources and their licenses. CrewKite is by Roots No Limits LLC, created by Raymond J. Kraft.
