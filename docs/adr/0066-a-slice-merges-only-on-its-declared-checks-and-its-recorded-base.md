# 0066. A slice merges only on its declared checks and its recorded base

- Status: Proposed
- Date: 2026-12-04

## Context

Each writing slice of a plan passes a gate in its own copy before it merges ([ADR 0045](0045-the-orchestrator-proposes-and-the-controller-assigns.md)). Which checks run there is a project setting, narrowed by a recipe's graph ([ADR 0062](0062-a-recipe-graph-is-data-the-runner-obeys.md)). The plan itself never says what done means for a slice. A gate whose commands I did not allow let the slice merge with a line that said the checks did not run. Manual runs no gate, so a plan run in Manual merged every slice unchecked. The thread keeps its nine newest check runs, so nothing tied a slice to the run that passed it once a long plan rolled them over.

A plan also assumes the copy it was made for. Slice 3 depends on slices 1 and 2. If I discard the copy after the plan stops, merge in a remote branch, or accept and keep going, a Retry of slice 3 builds on a copy the orchestrator never saw. The replay compares the lane with the thread copy path by path, so it writes cleanly and nothing says the plan no longer holds.

## Decision

- Each slice of the orchestrator's plan carries `doneWhen`, a list of check IDs from the thread's enabled checks. The orchestrator's brief lists those checks by ID and name, and the plan example declares the first one.
- While the project has a check switched on, a slice that writes names at least one. A slice that only reads names none. With no check switched on, a writing slice names none, and its card says no checks declared. In Manual no check runs after a turn, so the brief asks for an empty list on every slice, and a writing slice may name none or leave the list out. A plan made in Manual is recorded on the plan.
- A missing list counts as an empty one. With a check on, a writing slice that leaves it out breaks the rule, and the retry says it names no check. A plan that breaks the rule is refused at proposal on the path a plan that fails the schema takes. The orchestrator gets one retry with the reason, then the plan stops with the line. Run checks the rule again against the checks switched on now and the flight mode, so a check switched off after the proposal refuses Run with a line that asks for a new plan. A plan made in Manual whose writing slices have empty lists refuses Run in Balanced or Glide with a check on, and the line names the switch from Manual.
- When a plan runs, the controller writes one record per writing slice: the declared checks and where each stands on the slice's latest state, the slice's base, and what its merge left in the thread copy. Migration 031 adds the table. The card shows a copy of the checks.
- A slice's gate runs its declared checks whatever the recipe's slice stage names. A declared check counts as passed only when a run the controller started on the slice's final state passed. A writing turn sets every declared check back to not run yet. A gate that ends without running one, as when I did not allow the commands, stops the slice before its review.
- The merge refuses a slice with a declared check that did not pass. Manual runs no gate, so Run refuses in Manual before any builder turn when a slice it would start declared a check, and names Balanced and Glide. A slice whose declared check no gate runs now, as after a switch to Manual or with the check switched off while the plan runs, fails after its build, before its review and challenge.
- Each merge records, for the slice, where its declared checks stand on what merged and the paths the slice changed. Only the merge and the checks after it write that part of the record. A declared check that the checks after a clean merge run stands as it ended there, so one that fails on the thread copy holds Accept. When those checks end held, as when a setting changed while they ran, only a run that did not pass is recorded, since a pass under changed settings verifies nothing. A later Run of the slice changes where its checks stand on its new lane, and leaves what merged alone until its own merge.
- After a resolve turn, what the orchestrator merged is the slice's final state. The slice's declared checks run on the thread copy after that merge, and one switched off since counts as not run. One that does not pass leaves the slice failed.
- When a plan stops for any reason, a restart included, each done slice whose merged work has a declared check with no pass on it shows failed, so the card offers Run on it. This covers checks after a resolve turn that were stopped, held or never started. A held result after a resolve turn leaves the slice failed even when its run passed. The card shows where the checks stand on what merged.
- Accept refuses while a slice of any of the thread's plans merged work whose declared checks did not pass on what merged, and the thread copy still changes a path that slice changed. Running the slice again until its merge passes, or discarding those paths, lifts it. Accept and Discard forget a merge whose paths all match the base again, so a later edit of those paths brings no refusal back.
- A slice's base is the thread's base commit and a digest of every file in the thread copy by path, mode and blob oid. A slice records it the first time a Run queues it. Each of the plan's own merges moves the record of the merged slice and of every slice that is not done to the copy as that merge left it. A resolve turn that fails moves the records of the slices not done the same way, since its edits are the plan's own. When the copy moved from the resolving slice's record, the turn wrote part of the slice, so that record keeps it as merged with no declared check passed, on the conflict paths. Accept refuses it until a Run of the slice merges. A stop, restart or halt while a resolve turn is open does the same before any waiting slice merges at the stop, so that merge stands on what the resolve turn wrote. The stop reaches the turn after that, so the records move again once the stopped turn settles. The card names it as the turn of a blocked slice in a plan that no longer runs. A quit or a crash before it settles moves the records when the controller records the turn's end, at the quit or in recovery.
- Before a slice's work merges, the controller compares the thread's base commit and the copy's digest with the slice's record. A difference means something outside the plan changed what the slice was planned against, such as an Accept, a discard, a merge from a remote or an edit in the thread. The merge writes nothing, the slice shows failed with the reason and Run on that slice as the next step, and the plan stops. Slices already done keep their work.
- Run on one slice and Retry record the current base for each slice they queue. Run plan keeps the recorded base.
- Only a plan stored before this has a writing slice with no doneWhen list on its card. A new plan's card gives every writing slice a list, empty where the reply left it out, so a missing list in a new reply never reads as a stored plan. The controller writes no records for a stored plan with no list, so its slices meet no declared checks, no base guard and no Accept refusal, and Run does not refuse it. It runs as plans did then.
- A Glide plan whose copy cannot be read when it would start waits for Run plan, with a line that says why it did not start.

## Why

Done is a claim, and a model's claim about its own work is the one the controller never takes ([ADR 0002](0002-authority-in-deterministic-code.md)). A check named in the plan makes done something the controller can test. Reading the result only from runs the controller started keeps a model's report out of the decision.

The list names checks by ID from the enabled set, so it can only point at something the project already runs. A command written into the plan would let a model choose what verifies its own slice.

For a project with no checks I took the smallest honest rule. Refusing every plan there would stop people who use CrewKite on projects without tests today. An empty list with "No checks declared" on the card keeps those plans running and keeps the gap in view.

A denied gate used to let the slice merge. That made done depend on whether I clicked Allow. A declared check that did not run now reads as not passed, the same as one that failed.

The base guard compares the commit and the content. The content is what the slice was planned against. The commit catches an Accept, which leaves the copy's files alone and moves what the replay and Changes compare against. The digest comes from the pass over the thread copy the replay already makes, so a merge reads nothing more. Run reads the copy once.

Run on one slice and Retry record the base again because choosing one slice is my word that it should run on the copy as it stands. Run plan resumes the plan as planned, so it keeps the guard. I did not add a replan flow for one slice. Run and Retry already run a slice again from a fresh copy, and sending the request again gets a new plan from the orchestrator, which reads the last plan's results.

What merged gets its own verdict because a slice's checks also run on lanes that never merge. A Run after a failed resolve can pass its gate and then be refused at the merge. That pass says nothing about what the thread copy holds, so Accept reads only what the merge and the checks after it wrote.

## Consequences

- A slow check that a slice declares runs at every gate of that slice, including in a recipe whose slice stage leaves it out.
- A Manual thread keeps running writing plans, with no declared checks and no gate. If the orchestrator names a check there anyway, Run refuses with done-when-manual, as it does for a plan that declared checks and then meets Manual. A plan made in Manual with empty lists and run later in Balanced or Glide with a check on is refused with done-when-changed, and a new plan or Manual runs it.
- An Accept between two Runs of one plan makes the next merge refuse once, and Run on that slice moves on. Run plan after the copy changed builds the slice before its merge refuses it. A check at Run would save that turn. I kept the refusal at the write.
- The digest follows the Changes tab rules, so an ignored folder such as node_modules never trips it. A check that writes a tracked file already fails its run.
- Accept reads the records of every plan in the thread, so an older plan's unverified merge still refuses after a newer plan replaces it on the card. Its line names the files to discard, since the older plan's card is gone.
- Moving a file the slice added lifts the refusal, since its old path then matches the base. Accept's own required checks still run on what it commits.
- A resolve turn can write paths the slice never changed. Accept lifts the refusal once the slice's own paths match the base again, even if the resolve turn left changes elsewhere. Those stay in Changes for me to read.
- A reviewer that edits one of the slice's own files after the gate still reaches the merge with the gate's result. The review roles only read, so I left that case to them.
- An edit outside the plan made while a resolve turn is open is taken in with the resolve turn's own writes, because the controller cannot tell the two writers apart.
- A replay interrupted by a crash reads its own files as an outside change, and Run on the slice recovers.
- A clean merge's verdict starts as the lane's, and only a merge-stage run overwrites it.
