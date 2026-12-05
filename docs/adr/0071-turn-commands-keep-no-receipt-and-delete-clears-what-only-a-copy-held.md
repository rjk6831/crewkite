# 0071. Turn commands keep no receipt, and delete clears what only a scratch copy held

- Status: Proposed
- Date: 2026-12-05

## Context

A demo run showed four faults that share one cause: a change whose answer came late held every other change, and the controller kept a thread for a process that could only ever touch that thread's own copy.

- Stop pressed while a permission card was open answered after the desktop's 5 second deadline. The receipt held, the banner said "An action has an uncertain outcome", and Retry exact command could not end it, because the turn it named had already stopped.
- With the hold in place, Delete was refused like any other change. When the hold went, Delete was refused again with `ownership-unknown`: a provider group from the stopped turn could not be proven gone.
- Delete took 12.2 seconds. The thread's folder was removed on the event loop before the command answered, and a scratch copy with installed dependencies holds about 100,000 files.
- A project could not be removed at all.

[ADR 0049](0049-provider-setup-sends-again-without-receipt-replay.md) took provider setup out of receipt replay. [ADR 0007](0007-recover-from-durable-facts.md) makes a writer transfer wait until the old writer is proven stopped. [ADR 0064](0064-a-chat-threads-effects-and-webhook-posts-have-a-ledger-row.md) holds a thread's delete while an effect outside its copy has no settled result.

## Decision

### Turn commands and held changes

- StopChatTurn and ResolveChatPermission keep no desktop receipt, take no window lock and skip their connection's line in the controller. Sent again, the controller refuses them as `no-active-turn` or `permission-not-pending` and changes nothing.
- The banner names the first held change. Discard drops that one held change after a confirm that names it. It does not send it again and touches no controller record.
- DeleteChatThread and RemoveProject get past the hold. When either answers, every held change that names a removed thread or project is dropped. A delete answered `task-not-found` and a removal answered `project-not-found` count as removals, since an earlier send already took what they name.

### Delete

- A delete or a project removal is not a writer transfer under ADR 0007. Nothing writes after it, so it does not wait on ownership.
- A provider process or a check CrewKite cannot prove gone could only write inside the thread's copy, and the copy goes with the thread. Delete goes ahead, names the process group in its answer and its `chat-deleted:<task>` journal row, and never signals it. A group number may belong to another program by then.
- Delete still refuses while a turn or a check of this controller runs in the thread, while a dependency copy is being prepared, and on every hold of ADR 0064. The delete dialog lists those holds with their own Check, Settle and Cancel, and Delete stays off until each has a result.
- The thread's folder goes after the delete answers, off the event loop. Startup removes any folder a `chat-deleted:` row still names.

### Remove project

`RemoveProject` takes `{ projectId, confirm: 'explicit' }`. `ReadProjectRemoval` reads what it would take for the confirm. The command line is `crewkite project remove <project> --confirm`. The steps:

1. Refusals come before anything of the project is removed: a task with records of runs from before chat, and any thread refusal from Delete, named with its thread.
2. Each thread's base ref `refs/crewkite/threads/<task>` and any base a merge check fetched under `refs/crewkite/fetched/<task>` are deleted in one `git update-ref --stdin`. A thread delete removes the same two refs. If the transaction never commits, the next turn or Accept writes it again ([ADR 0040](0040-accept-from-the-thread-base.md)).
3. One transaction removes each thread the way Delete does, journal row included, then the project's notes, design system with its versions and findings, repository policy, recipe folder, recipes with their versions and schedules, recipe runs, slice results, plan graphs, its turn usage rows, its path and the project. It emits `project.removed`.
4. After commit the thread folders go, as in Delete.

The project folder is never read or written beyond deleting CrewKite's own refs. Branches CrewKite accepted or pushed stay. Adding the folder again registers a new project.

## Why

A receipt exists so a change with an unknown outcome is never repeated blind. Stop and a permission answer are safe to repeat: the controller turns a repeat into a refusal that changes nothing. Holding every other change on them protected nothing and locked the window when Stop mattered most.

ADR 0007 guards against two writers in one place. Delete removes the place. A process left in a copy that no longer exists writes nowhere CrewKite or the person reads, so waiting on proof bought nothing and left a thread nobody could remove. I kept the group in the answer so the person can look for it.

Effects outside the copy are different. A push or a GitHub write lands where the person works, and the ledger row is the only record of it, so those still hold until they have a result. I put their Check and Settle in the dialog so no hold is out of reach from where it blocks.

I ruled out deleting tasks with runs from before chat in Remove project. Repository runs write in the person's own checkout, and their rows are the only record of a writer that may still run there.

## Consequences

- A stop whose answer is lost leaves no trace in the desktop. The thread's events show whether the turn stopped.
- A process CrewKite could not prove gone may keep running after its thread is deleted. CrewKite says so and does not stop it.
- A crash between commit and the folder removal leaves a folder that startup removes. A crash after the base refs went and before commit leaves refs that the next turn writes again.
- A project with tasks from before chat cannot be removed yet. That needs its own decision on how those records end.
- The receipt hold is still global. Scoping it to one thread is a larger change.
