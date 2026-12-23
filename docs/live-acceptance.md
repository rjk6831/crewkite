# Live acceptance

Sprints 1 and 2 built second accounts, account sets, API budgets and lane sets on scripted peers. Scripted peers cannot show what a provider's client does on a real sign-in, so a set of checks is left that only I can run, on my own accounts. Until they pass, both second accounts carry a Preview badge. This page lists every one of them in the order I run them.

Nothing here runs by itself. No agent signs in or reads a credential store for these checks, and the command starts no turn and sends no prompt.

## Running it

```text
pnpm crewkite acceptance
pnpm crewkite acceptance run
pnpm crewkite acceptance run --only identity-fields,api-budget-stop
```

`acceptance` with no action lists the checks and today's verdicts. `run` walks them in order. For each check it prints what to look for and what a pass and a fail look like, then the steps, and waits while I do them. The sign-ins and the clicks are mine. After each group of steps I press Enter and the command reads status from the controller: the connections read, the catalog read and, for the checks that need one, the thread read. The connections read is the one `crewkite connections` makes, the thread read is the one `crewkite thread show` makes, and the catalog read is the one the model pickers make. That last one can refresh a stale model list, as the desktop does. The command sends nothing else to the controller. If a read fails, it says so and asks whether to read again, skip the check or stop.

From the reads it prints the evidence and suggests a verdict when the reads can settle one. Enter takes the suggestion. Some facts no read shows, such as which sign-in choices a client offered, so for those the command suggests nothing and I answer p for pass, f for fail or s for skipped. A one-line note follows, for the words a provider used or the path of a file. The note is free text, so I keep identities and keys out of it.

The record goes to `<home>/acceptance/<date>.json`, one file for each day, in the order of this page. It holds the verdict, the verdict the reads suggested, the platform, the evidence lines and the note. It never holds an identity: a check on identities records only whether one was reported and whether it looks like an email address. A check already recorded as pass or fail today is left alone on the next run. A skipped check does not count as done, so the next run offers it again. `--only` runs the checks it names again. Typing q or ending the input stops the walk, which exits 2, and what was recorded stays. A walk that finishes exits 0 whatever the verdicts are, and a recorded fail does not change that. A usage error also exits 2, and a command that failed exits 1.

## Before I start

- Two accounts at each of OpenAI and Anthropic, one of each already signed in as the first sign-in.
- A disposable repository registered as a project, for checks 6, 7 and 9.
- For check 1, a throwaway user profile on macOS, or a spare computer, with its own CrewKite home. The record from that profile is in its own home, so I copy it out before I delete the profile.
- An API key with little credit for check 8.
- A controller that is running. Checks 6 and 9 ask me to restart or forget accounts, and the command opens a fresh connection for each read, so a restart between two reads is fine.

Checks 2 and 9 run on macOS and again on Linux. The record keeps the platform.

## The checks

### 1. An Anthropic API sign-in leaves subscription sign-ins alone

Id `console-sign-out`.

Anthropic documents a Console sign-in that needs no API key and signs out every subscription sign-in on the computer. An API connection's folder is set to the Console method before its sign-in line is shown, so the client should not offer the keyless choice on the first attempt. I have not seen that on a real client.

Warning. This check can sign out every Anthropic subscription sign-in on the computer it runs on, mine included. I run it only on a throwaway profile with a throwaway Anthropic account, never on the account I work from. The command asks me to type yes before it starts. On my main profile I press s at this check, or I start the walk with `--only` and name the checks after it.

1. Sign in the first Anthropic account on the profile and connect Anthropic in CrewKite.
2. Run `crewkite connections add anthropic --label throwaway`. Run the sign-in line it prints in a terminal. Write down the choices the client offers. Pick nothing yet.
3. If a choice that needs no API key is on the list, pick it, finish the sign-in and run `crewkite connections check <id>`. If none is offered, press Ctrl-C and leave this step empty.

Look for the list of choices on the first attempt, and the first sign-in's state after step 3.

Pass: no choice without an API key is offered on the first attempt, and the first sign-in reads signed in at the end.

Fail: that choice is offered on the first attempt, or the first sign-in reads signed out after the API sign-in. If it was offered and picking it left the first sign-in in place, I still record fail and say so in the note, since the line or the card has to change before two Anthropic sign-ins ship.

### 2. Anthropic account 2 signs in and out without touching account 1

Id `anthropic-folder-sign-in`.

The client keeps each folder's sign-in under that folder's own name, in the system credential store on macOS and in a file on Linux. Signing account 2 in or out should leave my own sign-in as it was.

1. Run `crewkite connections add --subscription anthropic --confirm`. Run the sign-in line it prints, choose an Anthropic subscription account, then run `crewkite connections check <id>`.
2. Run `crewkite connections forget <id> --confirm`. It signs account 2 out in its own folder.
3. Add account 2 again and sign it in, so the later checks have it.

Look for account 1's state at each of the four reads.

Pass: account 1 reads signed in every time, account 2 reads ready, then gone, then ready.

Fail: account 1 reads signed out at any read.

### 3. OpenAI account 2 signs in as a second identity

Id `openai-second-account`.

1. Run `crewkite connections add --subscription openai --confirm`, or choose Add a second account on the OpenAI card.
2. Sign in with the subscription method as a different identity from account 1, then run `crewkite connections check <id>`.
3. If the provider refuses, paste its words into the note and leave out any email address. A per-device limit on paid accounts is one such refusal.

Look for the account's state after the check, and for the provider's own wording on a refusal.

Pass: account 2 reads ready with a subscription sign-in, or the provider refuses and CrewKite shows its words as they are.

Fail: the sign-in ends with no account and no words from the provider, or the words were changed on the way.

### 4. Each client reports an identity for a subscription sign-in

Id `identity-fields`.

The duplicate check refuses a second account whose identity matches the first. It needs something to compare.

1. With both second accounts signed in and checked, press Enter. There is nothing else to do.

Look for whether each second account carries an identity.

Pass: every second account that is ready reports one. An account that is not ready yet is left out of the verdict and the evidence says so.

Fail: a second account is ready and reports none. The duplicate check then compares nothing for that provider, and I have to say so on its card.

### 5. Two Anthropic accounts on the same plan report the same windows

Id `anthropic-window-sets`.

1. Let both Anthropic accounts read their usage. The rail reads them on its own, and `crewkite usage refresh --family anthropic` asks again for account 1. Press Enter once both show a percent.

Look for the window IDs of each account.

Pass: both accounts report the same set.

Fail: the sets differ. Both lists are in the evidence, and I change how the rail draws two accounts before the Preview badge goes.

### 6. Builder on account 1 and reviewer on account 2, across a restart

Id `roles-across-restart`.

I create a thread on the disposable repository first and give the command its ID when it asks.

1. Run `crewkite thread use-account <task-id> 1 --confirm`, then send a message so a builder turn runs.
2. Run `crewkite thread use-account <task-id> 2 --confirm`, then run a reviewer turn from the thread in the desktop. The reviewer runs on the other provider, since the builder keeps its account.
3. Quit CrewKite and its controller, start it again and press Enter.

Look for the route of each turn, read from the thread: the first sign-in, the second account or an API key.

Pass: each builder turn ran on account 1, each reviewer turn on account 2, no turn ran on an API key, and every turn keeps its route after the restart.

Fail: a turn ran on the other account or on an API key, or a route changed across the restart.

### 7. Plan lanes on both accounts of a provider

Id `plan-lanes-both-accounts`.

1. On the plan card, put one lane on set 1 and another on set 2 before Run. Both lanes need the same provider.
2. Run the plan and wait for it to end.

Compare each slice turn with its lane on the current plan. An untouched lane inherits the thread's set, initially set 1. A provider with one account uses it on both sets. A later change to the thread's set can hide the inherited choice. A hand assignment can override a set. The check leaves the verdict to me when it cannot confirm the choice.

If I read too early, I wait for the plan to finish and type `r` at the verdict prompt. This reads the evidence again without running another plan.

Pass: every slice turn ran on the account of its lane's set, one provider has slice turns on both accounts, every lane has a set, and no slice turn ran on an API key.

Fail: a lane ran on the account I did not choose for it, or on an API key.

### 8. An API connection stops at its budget

Id `api-budget-stop`.

1. Use a real API key with little credit. Run `crewkite connections budget <id> 0.50`.
2. Assign the connection to a thread with `crewkite thread use-api <task-id> <id> --confirm` and send turns until a send is refused. The send prints that the connection reached its monthly budget. With `--json` the reason is budget-reached.

Look for the connection's reported spend against its budget, and the refusal on the next send.

Pass: reported spend reaches the budget and the next send is refused. The reads show the spend and never the refusal, so the command suggests no verdict and I record it myself.

Fail: the spend never reads as reported, or a send goes out past the budget.

### 9. Account 1 runs after account 2 signs out

Id `sign-out-then-run`.

This one signs both second accounts out, so it comes after the checks that need them.

1. Run `crewkite connections forget <id> --confirm` for each second account. It signs each one out.
2. Use a thread with no API connection assigned, or run `crewkite thread use-api <task-id> --off`. On set 1, send one short message and wait for the reply.

Look for the new turn: its state, its failure if any, and its route.

Pass: the second accounts are gone before the turn and stay gone. The turn finishes on account 1 of a provider whose second account I removed. A turn on an unrelated provider leaves the check open.

Fail: a second account remains, or the turn fails, stops, or runs on another route.

### 10. The bench comparison on live runs

Id `bench-live`.

1. Run the live pass [docs/bench.md](bench.md) describes, for one subscription alone and for Local. Put the run file paths in the note.

Nothing is read from the controller for this check.

Pass: each run file exists, names its configuration and holds real figures.

Fail: a run file is missing, or it holds scripted numbers. A scripted number never goes in the results table.

## What passing changes

A pass on real accounts is evidence. I still decide what it changes. The Preview badge on the second accounts stays until a live run has signed in to each of them, which checks 2 and 3 do. A failed check opens a fix and runs again before the badge comes off.
