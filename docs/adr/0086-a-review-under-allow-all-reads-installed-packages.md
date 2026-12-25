# 0086. A review under Allow all reads installed packages without asking

- Status: Proposed
- Date: 2026-12-25

## Context

A reviewer, challenger, planner, advisor or side question only reads. It ignores the Permissions policy, so the thread's Allow all never reaches it. OpenAI and Anthropic never ask on these turns. Google and Grok ask before they read outside the scratch copy.

The scratch copy holds committed files, so it often has no installed packages. A Google or Grok review that checks a type or a library call goes to the project's own `node_modules` and stops there until I answer. On a thread set to Allow all, that stop holds up a crew I expected to run to the end.

## Decision

- On a turn that only reads, CrewKite answers a read or a search by itself when the thread is on Allow all and every path in the ask resolves inside `node_modules` at the top of the thread's own project.
- The policy is read at each ask, so a change during the turn counts.
- Links are followed before the check. A workspace package linked to its source is outside. A `node_modules` that is itself a link gets no automatic answer.
- The check reads every frame the client sent about the call. A call first named an edit, a path that does not exist, a `..` segment or a value CrewKite cannot place comes to me.
- CrewKite picks only the client's one-time option. The thread records the answer as the Permissions policy's.
- Flight mode does not matter. Balanced asks about a builder's risky actions, and a read of installed packages is not one of them.
- Edits and commands on these turns are still declined.

## Why

Package code is public in most projects, and the reads are the ones a review needs most. I kept the rule to one folder because a wider one would reach `.env` files and other projects.

I ruled out passing Allow all through to these turns. Google and Grok would then read anything on the disk that the client can open. I ruled out copying the packages into every review's scratch copy, which costs minutes and up to 2 GiB a copy. An allow button for the thread would still stop the first review.

## Consequences

- A package folder can hold a secret, such as a token a tool cached there. A review that reads it sends it to the provider. A thread on Ask each time or Allow edits still asks.
- A search of the folder can return anything the packages contain.
- CrewKite checks the path when it answers, and the client opens the file afterward. A program that swaps a folder for a link in between can defeat the check. It would already need to write to the project as me.
- Packages in a workspace member's own `node_modules`, in Python environments and in other languages' folders still ask.
- I have tested this with scripted clients. A live Google or Grok review can name a path in a way the check cannot place, and then it asks as before.
