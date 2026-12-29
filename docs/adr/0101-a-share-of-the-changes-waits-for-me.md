# 0101. A share of the changes waits for me

- Status: Proposed
- Date: 2026-12-26
- Extends: [ADR 0087](0087-a-change-lands-without-me-only-inside-rules-i-saved.md), with a last gate that opens or closes by chance

## Context

When changes merge by themselves I read the ones that a gate held. I never see the ones a gate should have held and didn't. The rules, the review and the checks can all be a little wrong in the same place for weeks, and every number on the assembly line would still look good.

## Decision

The rules of a project take a share: one change in N waits for me although every gate let it through. It starts at none, and 1 means every change. It counts at the levels that merge.

CrewKite draws after the last gate, right before the merge, with the random numbers of the system. A picked change is held with its pull request open. Try again merges it on the same commit, after one more look at GitHub. Keep out leaves it.

- A picked change stays picked until I start it. More work in the thread, a loop or a night pass doesn't free it.
- Each new commit is drawn again, because a commit that takes in a moved base is a different change.
- A change I start by hand is not drawn. If a repair writes to it after that, it is.
- A smaller share is a looser rule. Where changes merge, only the window can save one, and nobody can lower it from a terminal to let a change through.
- A picked change is not a failed one. It doesn't count toward the three in a row that pause a project. On the assembly line it has its own number, and it counts as right the first time when it merges as it was.
- Taking back a merge that broke the base is not drawn. It has to happen at night, and it puts back what was there before.

## Why

I draw last because a pick that is known earlier can be avoided. A model that reads the thread, or a program that reads the database, finds nothing before the change has passed.

A count, such as every tenth change, would be easier to explain. It would also be easy to predict, and a loop that runs ten times a night would always have the same item read.

I thought about picking changes by their risk. The rules hold the risky kinds already, and a share that follows the same opinion about risk would miss the same mistakes.

## Consequences

- At night a picked change waits until morning, and the ones behind it in line go on without it.
- The share is a chance. With one in ten, ten changes can go by with none picked.
- After a restart right before a merge, or when the base moves, a change can be drawn twice. That makes a pick a little more likely than the share says, and never less.
- A person who presses Try again without reading makes the spot check worthless. CrewKite can't tell.
- The rules have one more field, so their fingerprint changes. Rules saved before this read as none.
