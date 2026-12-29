# 0109. Work on the same files waits before it is written

- Status: Proposed
- Date: 2026-12-26
- Amends: [ADR 0092](0092-changes-of-a-project-merge-one-at-a-time.md) with a wait that comes before the line

## Context

The line lets one change merge at a time, and the next one takes it in. When both wrote the same file, the second one may conflict only then. By that time its turns are paid for, and a model has to write the work again on a base that moved. At night, with several loops in a project, that can go on for hours.

## Decision

- Where changes merge by themselves, a change holds the files it works on. For a landing those are the files it changed. For a loop's run they are the files its plan names.
- A part of a loop's plan that would write a file which an earlier change holds waits before it starts. The thread says once which change goes first and on which file. The other parts of the plan go on.
- A loop with no file names in its plan may write anything. So it waits for every earlier change, and later loops wait for it. It then does one item at a time in a project.
- A landing of mine that shares a file with an earlier change waits before its gates. When the way is free it takes the new base in, and the review and the checks run on the result.
- A loop that changed a file its plan did not name, while another change holds that file, is held for me.
- The order is the time the work began, so two changes never wait for each other.
- A wait ends when the change in front has landed, was stopped or is held. A change that is held for me holds no files.
- A thread I work in is never kept from starting.
- Below the levels that merge, nothing waits.

## Why

I looked at locks on files that a model takes while it works. A turn that ends badly would leave them behind, and a model could forget to ask for one. The names in the plan are there before the first line is written, and the files of a finished change are a fact.

I also looked at letting both write and merging the results. Git sees only lines that touch. Two changes to one file can both be right and be wrong together.

## Consequences

- A loop whose plan names no files gets less done in a night. Naming them is what lets parts run side by side.
- Names count as one file when they differ only in upper and lower case or in how an accent is stored, because most Macs see one file there. A folder name holds everything in it.
- A change that waits for me gives its files free. If I land it later, it meets the newer base and its gates run again.
- The wait stays in memory and in the landing's record. After a restart CrewKite works it out again.
