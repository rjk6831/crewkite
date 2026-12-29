# 0104. A loop starts from the newest main

- Status: Proposed
- Date: 2026-12-26
- Amends: [ADR 0098](0098-a-loop-works-through-a-list-i-committed.md), which read a list and started its run at the project's HEAD

## Context

CrewKite never moves the checkout I work in. A change that lands on its own merges on GitHub, and my HEAD stays where it was until I pull.

I found the problem when I played a whole night. Each run of a loop started from my HEAD, so the second item of a list did not see what the first one had merged. Its own checks ran on old files. The line caught that, because every change takes in the base before it merges, but it cost a repair or a conflict each time. A list where one item builds on another could not work at all.

## Decision

In a project whose landing rules reach a merge, a loop's run starts from the newest commit of the base branch. CrewKite fetches it right before the start, and the thread says which commit it is.

A run starts from my HEAD, as before, when:

- landing is paused, or the remote is no longer the one of the rules
- the fetch fails
- I have commits that the base does not have
- a file came in that a provider's client or Git would run, such as `.mcp.json` or anything under `.claude`

A checklist item counts when it is open at my HEAD and still open at the newer commit. A feature that needs the one before it waits while that one is landing. It can start once the base holds the merge.

A thread I start by hand starts at my HEAD, also from a recipe.

## Why

Moving my checkout would have been simpler. I may have open edits there, or an editor and a server that read those files. No setting that lets changes merge should touch them.

The two conditions on a list keep ADR 0098 as it was. The newer commit can take an item away, because it was ticked there. It cannot add one, so nobody who can push to the base gives my computer work.

The provider's client reads its settings outside the sandbox. A hook that somebody merged an hour ago would run as me, on a commit I never pulled. So such a file keeps the loop at my HEAD until I pull it.

## Consequences

- Each start of such a loop fetches from GitHub once.
- After a change to a client's settings merges, runs start from old files until I pull. The thread's first line then names no commit.
- A run reads the instruction files of the newest commit, such as `AGENTS.md`. Whoever can push to the base can write there, as they can for anyone who pulls.
- A new item on the base starts nothing until I pull.
- My yes to a loop's checks covers the scripts I saw. When the newer commit changes one, the thread asks or runs it by its own permission, as for any check.
- A merge that was undone or taken back is no ground for the next feature. The loop pauses and waits for me.
