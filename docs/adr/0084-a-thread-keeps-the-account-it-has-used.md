# 0084. A thread keeps the account it has used on each provider

- Status: Proposed
- Date: 2026-12-23
- Amends: [ADR 0075](0075-a-second-subscription-account-per-provider.md) for Continue on the other set and for changing the set of a thread that has run, and [ADR 0077](0077-a-plan-lane-can-run-on-its-own-account-set.md) for a set choice that clears the guard

## Context

ADR 0075 let me move a running thread to the other account set. The limit card offered Continue on set 2. The set chip, the Crew tab and `crewkite thread use-account` could make the same move at any time. A thread that had used up OpenAI account 1 could carry on with the same work on OpenAI account 2.

I designed CrewKite to stay within each provider's terms. OpenAI's terms bar circumventing rate limits, and no provider has said how that applies to one person's two accounts. That move is too close to the line.

A handoff to a different provider is fine. It makes no difference which set the other provider's account is in.

## Decision

- Once a thread has used a provider, it keeps that provider's account. A turn that failed counts.
- The rule covers every change by hand: the set chip, the Account control on the Crew tab, `crewkite thread use-account`, and taking an assignment off. It reads the thread's own turns, so a detour through another provider or an API connection changes nothing.
- A provider the thread has not used can take either account. A thread on OpenAI 1 can go to Anthropic 2.
- Choosing a set moves the providers that are free. The thread names each account that stayed. With nothing free to move, the choice is refused.
- The limit card offers Wait for reset and Choose a provider by hand. Continue on the other set is gone, and so is its command.
- Automatic handoff stays inside the thread's set. Its guard now counts every turn of the thread, and choosing a set no longer clears it.
- A plan lane runs on the set I chose before Run, as ADR 0077 decided.

## Why

I check the rule against turns because a turn records the account that did the work. One function answers for every path by hand, so the app and the CLI cannot disagree.

I ruled out fixing the whole set after the first turn. It is easier to show, and it would block OpenAI 1 to Anthropic 2, where nothing is wrong.

## Consequences

- A thread at a limit waits for the reset or moves to another provider. Using the same provider's other account takes a new thread, which starts without this thread's history. `crewkite thread new --account 2` starts one from a terminal.
- A first turn that fails fixes the account it ran on.
- One thread can still use both accounts of a provider when I set that up before the work runs: a crew role on its own account, or plan lanes on both sets. A lane can go to the other set before Run even when the thread has used that provider.
- Signing a second account out in Settings removes its record. Threads that used it go back to the first sign-in.
- The bench starts every thread on set 1, so the second accounts of `crew-two-accounts` take no turns until the runner can start a thread on set 2.
- A thread saved by an earlier 1.1.0 build can hold turns on both accounts. It still opens, and both count as used.
