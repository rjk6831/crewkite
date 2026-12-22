# CrewKite

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/crewkite-wordmark-inverse.svg">
  <img src="docs/images/crewkite-wordmark.svg" alt="CrewKite" width="320" height="114">
</picture>

CrewKite is a local workspace for the coding agents you already pay for. It runs Google, OpenAI, Anthropic and Local models through their own clients (Antigravity CLI, Codex, Claude Code and LM Studio) as threads on your own computer, each signed in with your own plan. A thread can move from one provider to another and keep its messages and its edited files.

CrewKite by Roots No Limits LLC. Created by Raymond J. Kraft.

## Why CrewKite

- Use the plans you already pay for. CrewKite runs each provider's own signed-in client and adds no plan of its own. An OpenAI or Anthropic API connection spends only on the thread or crew role you assign it to.
- Keep working when a limit hits. A thread moves to another provider mid task with its messages and edited files, by hand or by the handoff rule you pick.
- See every allowance in one place. The rail shows the five-hour and weekly windows each provider reports, or the weekly and model windows for a plan with no five-hour limit, and Local shows no limit.
- Split large work across providers. An orchestrator proposes up to 8 slices, the controller assigns each one by allowance and difficulty, and a reviewer, fixer and challenger check the result.
- Review before anything lands. Each thread works in its own copy of the repository. You read the diff, accept or discard each hunk, and Accept makes a new local branch while your checkout stays as it was.
- Approve what runs. Commands, edits and tool calls ask first unless your policy allows them, and subagents a provider starts show under the step that started them.
- Run your tests on demand. Run tests runs the project's test command in the thread's copy and shows the exit status and output, with no model involved and no credits spent.
- Run a local model beside the cloud ones. An LM Studio model assigned to a crew role takes slices that fit its context, at no cost beyond your hardware.
- Work on large repositories. A thread's copy has no file count cap and checks free disk space before it starts. A copy that runs out of disk leaves nothing behind, and Changes says when a file has no line diff and why.
- Keep your work on your computer. CrewKite has no account, sends no telemetry and hosts nothing. It is Apache 2.0.

## Status

Local model benchmarking is ongoing. On our multi-file coding task, CrewKite has not yet demonstrated repeatable end-to-end completion with the tested 20B model at 8K context.

I use five names for the parts of a project's setup.

- Context: project notes for every turn, plus writing rules and the project's design system for turns that write.
- Hooks: the project's checks, which run after each writing turn and again at Accept.
- Loops: runs that start on their own, on a schedule or when an allowance resets, inside the limits you set.
- Graphs: who runs each step of a plan. The ordinary plan picker offers Solo, Tandem and Balanced. Harness draws all six built-ins, and the plan card shows each step's state as it runs.
- Results: one record per plan step of what ran, what it used and what became of the change, kept on this device.

A recipe is the file in the project that saves a graph with its hooks and its loop. The Recipes page edits assignment rules and checks for each stage. A crew can name up to two builders beside its main builder. Choose [Long run](docs/preview.md#run-a-feature-loop) in a recurring recipe to work through features in separate copies, verify each merged candidate and leave Accept to you. The Design page shows which committed style files read a token and captures the views you declare from a running local preview. The [changelog](CHANGELOG.md#100) lists the 1.0.0 changes.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/crew-finished-dark.png">
  <img alt="A CrewKite thread on demo-shop after a crew run: a challenger that checks each claim against the code, the line Crew finished: 4 slices, 5 reviews, 1 fix, and the change accepted to a branch. The rail shows Google, OpenAI, Anthropic and Local allowances." src="docs/images/crew-finished-light.png">
</picture>

A crew can work a large request in slices. In the Full crew preset an orchestrator model reads the request and proposes a plan of up to 8 slices. The controller checks the plan and assigns each slice using the graph's rules. Local takes a slice only when a crew role uses Local and the slice fits its context. Any model can read what another did through read-only thread tools.

## Changes in 1.1.0

I can keep two subscription accounts for each of OpenAI and Anthropic in Preview. A thread starts on Set 1 by default. On a plan I can pick a different set for each lane before it runs. Usage groups the accounts and API budgets by provider. A [monthly budget](docs/providers.md#api-budgets) stops the next send once recorded spend reaches the limit. A running turn can still take the total over it.

Grok is an optional provider with no Preview label. Enabling it includes automatic weekly allowance reads through the client, even if the old usage switch was off. [Provider setup](docs/providers.md) describes the fallback when the client has no reading.

## Install

Download the [latest release](https://github.com/rjk6831/crewkite/releases/latest) and check it against `SHA256SUMS` with `shasum -a 256` on macOS or `sha256sum` on Linux.

- macOS on Apple silicon: [CrewKite-macOS-arm64.dmg](https://github.com/rjk6831/crewkite/releases/latest/download/CrewKite-macOS-arm64.dmg). It is signed with Developer ID and notarized. Open the DMG, drag CrewKite to Applications and open it there.
- Ubuntu and Debian: [crewkite_amd64.deb](https://github.com/rjk6831/crewkite/releases/latest/download/crewkite_amd64.deb) or [crewkite_arm64.deb](https://github.com/rjk6831/crewkite/releases/latest/download/crewkite_arm64.deb), then `sudo apt install ./crewkite_amd64.deb`.
- Fedora: [crewkite.x86_64.rpm](https://github.com/rjk6831/crewkite/releases/latest/download/crewkite.x86_64.rpm) or [crewkite.aarch64.rpm](https://github.com/rjk6831/crewkite/releases/latest/download/crewkite.aarch64.rpm), then `sudo dnf install ./crewkite.x86_64.rpm`.

Linux is a preview. The [release ledger](docs/releases.md) records package and platform checks for each release. Google is not available on Linux. Windows is not supported yet. The [preview guide](docs/preview.md) covers install, uninstall and where state lives. Before opening 1.1.0 on an existing home, [quit 1.0.0 and back up the home](docs/preview.md#upgrade-from-100). Directory-preview import waits for a later release.

From source:

1. Install Node 24.22.0 and pnpm 12.11.2.
2. Run `pnpm install`, then `pnpm desktop:install` to download the Electron binary.
3. Run `pnpm demo` to open the desktop on a synthetic project with scripted providers. To use your own clients on Apple silicon, stage a package with `node scripts/package.mjs --id my-build` and open `bin/desktop` in the folder it prints. The script expects the pinned Node binary under `internal/tools` and a committed working tree.

Connect each provider once from its card in Settings > App > Providers. OpenAI signs in through CrewKite's own client home; your existing client sign-in stays separate. Later launches reconnect providers that were connected before. The API connections card on the same tab adds an OpenAI or Anthropic API connection with its own client folder, and the Crew tab on a new thread assigns it to the thread or to one role before the first send.

Check for Updates… sits under About in the CrewKite menu on macOS and in Help on Linux. CrewKite also checks once a day after launch and offers a newer release's download page. Updating is a manual download.

### Expired Anthropic sign-in

CrewKite 0.1.0 showed Anthropic as Ready when Claude Code's own sign-in had expired, and Anthropic turns stopped with "The Anthropic client is not signed in." From 0.3.0 the card reads signed out when Claude Code reports that it is not logged in, and says to sign in again. CrewKite does not compare the reported expiry time with the clock yet, because I have not captured how the client reports and renews it. A client that still reports itself logged in shows as signed in, and a turn it refuses stops with the same line. No credits or API billing are used. Run `claude auth login` in Terminal and choose your Claude subscription account, then click Connect on the Anthropic card in Settings > App > Providers.

OpenAI compatibility follows its protocol checks and replies; version 0.133.0 introduced the named read profile. Anthropic accepts builds from 2.1.259, and the Google quota reader accepts builds from 1.4.0. Only the minimum refuses, and CrewKite runs the newest trusted copy it finds, including the one inside a provider desktop app. Settings shows the found version and its checked-build date. [Provider routes](docs/providers.md#client-versions) lists tested builds, update commands and setup.

## Platforms

- macOS on Apple silicon runs OpenAI, Anthropic, Google and Local. [Grok Build](docs/providers.md#grok-build) is an optional provider.
- Linux x64 and arm64 run OpenAI, Anthropic and Local in a preview. Google, task writers, formatting and verification stay on macOS for now.
- Windows does not run CrewKite yet.

### Why no Windows yet

CrewKite's safety rests on POSIX behavior. Each provider client runs in its own process group, so Stop ends it and everything it started. The control socket is a Unix domain socket that only your user can open. Every client binary passes owner and permission checks before it runs, and file reads and writes refuse links that lead out of the working copy. Windows answers each of these differently, with job objects, named pipes and access control lists, so the port rewrites that whole layer. I will not ship Windows with weaker versions of these checks. The port is in progress, and Windows ships when it enforces what macOS and Linux enforce today. WSL2 is untested.

## Plans per family

CrewKite puts no plan gate of its own. Each family works on whatever plan its provider allows, and the provider's limits apply. CrewKite never falls back to paid API billing. The subscription routes for OpenAI and Anthropic stop a turn with a message when their client is signed in with an API key, because that bills per token. API billing runs only through an API connection you add and assign to a thread or a crew role, and [billing connections](docs/providers.md#billing-connections) says how. The [Google API connection](docs/providers.md#google-api-connection) accepts free and paid projects where permitted. [Provider routes](docs/providers.md#plans-per-family) has the longer notes on each line.

| Family | Account | Plan facts |
|--------|---------|------------|
| OpenAI | The OpenAI account its client is signed in with | As of 31 October 2026, OpenAI says its coding client is included in its Free, Go, Plus, Pro, Business, Edu and Enterprise plans. Usage limits depend on the plan, the model and the task. |
| Anthropic | The Anthropic account its client is signed in with | As of 31 October 2026, Anthropic includes its coding client in its Pro, Max, Team and Enterprise plans and leaves it out of Free. Pro and Max have a five-hour limit and a weekly limit that the Anthropic chat app shares. On 6 November 2026 Anthropic removed the five-hour limit from Ultra (formerly Max 20x); its weekly limit still applies, and its row shows the weekly window and the model's own weekly window, such as Fable. |
| Google | Your personal Google account | As of 31 October 2026, Google gives accounts without a paid plan a quota that refreshes weekly. Google AI Pro refreshes every five hours until a weekly limit, and Google AI Ultra has the highest quota. Limits follow available capacity. |
| Local | LM Studio on this computer | As of 31 October 2026, LM Studio is free to use at home and at work. Speed and context follow your hardware. |

## Google and your account

Google permits third-party interfaces to its unmodified agent over ACP. Connect Google starts setup. Google keeps the sign-in. Use your own account and keep the agent's credentials inside it. See [Google and your account](docs/providers.md#google-and-your-account).

## Roadmap

The [roadmap](docs/roadmap.md) tracks work after 1.1.0. Checklist work for loops and report runs are in the build and switched off.

- Check the [Google API connection](docs/providers.md#google-api-connection) on a paid project and qualify the full model list for Anthropic.
- Qualify Grok Build live on macOS and Linux.
- Windows, once the port above is done.
- Google on Linux, plus Linux task writers, formatting and verification.
- Large repository work off the controller's main thread, and per-hunk review for large files.
- Project notes fetched when a model needs them, and routing that weighs context size beside allowance.
- Published bench results: tokens, time and checks passed per family on the same tasks. The runner builds the crew configurations on scripted peers, and the live pass is mine to run.

## Why I built it

I build products for underserved niche markets, and I start each one by talking with the people who have the problem. Along the way I kept running into problems in my own workflow that no tool solved.

I work across several AI subscriptions and a local model, because each one is strongest at something different: backend work, frontend and design, or catching defects in review. Using them together on one repository meant separate apps and terminals, watching every usage meter, and writing handoffs by hand. Each new agent reread the whole context, and the style of the work drifted with every switch.

CrewKite is the controller I wanted: every provider in one thread, held to how I want my work done. Its review methods draw on open-source projects like multi, ADHD and Ponytail, [credited in the docs](docs/credits.md), so you get those ideas without having to find them first.

CrewKite is free and open source. Other people's open-source work has helped me a great deal, and this is my turn to give back. I am measuring efficiency with a benchmark now, and I will not claim gains until the numbers are in. Until then, what I want most is your feedback. My best product decisions have come from real people telling me what they need. Try it, and tell me where it falls short.

Raymond J. Kraft

## Principles

- Qualify official clients on their supported subscription path. Subscription sign-ins stay with those clients. The packaged Mac app saves a separate Google project key in Keychain. Local can save a token with my permission. CrewKite never falls back to paid API billing on its own.
- Report usage as observed. A gauge needs a real denominator, a source and a timestamp. Unknown is a valid state.
- Keep authority in code. Prompts and model output cannot grant permissions, raise limits or accept results.
- Preserve your source. Writers work in scratch copies. Results land as new local branches only.
- Keep the core small. Each new mechanism has to serve an enabled requirement or remove demonstrated work.

## Documentation

- [Preview walkthrough](docs/preview.md)
- [Uninstall](docs/preview.md#uninstall)
- [Architecture](docs/architecture.md)
- [Provider routes](docs/providers.md)
- [Usage and routing](docs/routing.md)
- [Continuity and recovery](docs/continuity.md)
- [Crew and permissions](docs/crew-and-permissions.md)
- [Terms](docs/terms.md)
- [Testing approach](docs/testing.md)
- [Roadmap](docs/roadmap.md)
- [Releases](docs/releases.md)
- [Design history](docs/history.md)
- [Architecture decision records](docs/adr/README.md)

Read [CONTRIBUTING.md](CONTRIBUTING.md) before you open a pull request. The [credits and notices](docs/credits.md) record pinned sources and licenses. CrewKite is licensed under the Apache License 2.0. See [LICENSE](LICENSE).
